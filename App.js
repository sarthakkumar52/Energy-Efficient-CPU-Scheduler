// App.js
import React, { useState, useRef, useEffect } from "react";

/*
Energy-Efficient CPU Scheduler — Single file React app
Features:
- EDF and E-EDF (energy-aware) simulation
- DVFS energy model E = k * sum(freq^3 * dt)
- Fractional execution support (simulate continuous work)
- Gantt chart (SVG), animated playback (play/pause/step)
- Export CSV / JSON, presets, responsive and modern UI (no external libs)
*/

function clamp(v, a, b) {
  return Math.max(a, Math.min(b, v));
}

function download(filename, text) {
  const el = document.createElement("a");
  el.setAttribute("href", "data:text/plain;charset=utf-8," + encodeURIComponent(text));
  el.setAttribute("download", filename);
  el.click();
}

export default function App() {
  // task model: { id, name, arrival, burst, deadline, remaining }
  const [tasks, setTasks] = useState([
    { id: 1, name: "T1", arrival: 0, burst: 3, deadline: 8 },
    { id: 2, name: "T2", arrival: 1, burst: 2, deadline: 6 }
  ]);
  const [name, setName] = useState("");
  const [arrival, setArrival] = useState("");
  const [burst, setBurst] = useState("");
  const [deadline, setDeadline] = useState("");

  const [algorithm, setAlgorithm] = useState("E-EDF"); // EDF | E-EDF
  const [horizon, setHorizon] = useState(20);
  const [baseFreq, setBaseFreq] = useState(1.0);
  const [maxFreq, setMaxFreq] = useState(4.0);
  const [kFactor, setKFactor] = useState(1.0);

  const [result, setResult] = useState(null); // { timeline: [], intervals: [], energy, util }
  const playRef = useRef(null);
  const [playIndex, setPlayIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [tickMs, setTickMs] = useState(400); // animation speed

  // helpers
  const resetSim = () => {
    setResult(null);
    setPlayIndex(0);
    setPlaying(false);
  };

  const addTask = () => {
    const a = Number(arrival), b = Number(burst), d = Number(deadline);
    if (!name || isNaN(a) || isNaN(b) || isNaN(d) || b <= 0) {
      alert("Please fill valid task fields (burst > 0)");
      return;
    }
    const id = tasks.length ? Math.max(...tasks.map(t => t.id)) + 1 : 1;
    setTasks([...tasks, { id, name: name || `T${id}`, arrival: a, burst: b, deadline: d }]);
    setName(""); setArrival(""); setBurst(""); setDeadline("");
    resetSim();
  };

  const removeTask = (id) => {
    setTasks(tasks.filter(t => t.id !== id));
    resetSim();
  };

  // core simulation
  function simulate() {
    // prepare pending tasks with remaining
    const T = Math.max(horizon, ...tasks.map(t => t.deadline + 1, 0));
    const pending = tasks.map(t => ({ ...t, remaining: t.burst }));
    const timeline = []; // per time unit: { time, runningId|null, freq }
    // We'll simulate up to horizon time units with fractional progress per unit
    if (algorithm === "EDF") {
      for (let time = 0; time < T; time++) {
        const arrived = pending.filter(p => p.arrival <= time && p.remaining > 0);
        if (arrived.length === 0) {
          timeline.push({ time, running: null, freq: 0 });
          continue;
        }
        arrived.sort((a,b) => a.deadline - b.deadline || a.arrival - b.arrival);
        const curr = arrived[0];
        // we execute 1.0 work unit per time unit at baseFreq
        const workPerTick = baseFreq; // normalized: basefreq = 1 means 1 work/unit
        curr.remaining = Math.max(0, curr.remaining - workPerTick);
        timeline.push({ time, running: curr.id, freq: baseFreq });
      }
    } else {
      // E-EDF heuristic:
      // At each time, find set of arrived tasks. Let earliest deadline among them be D.
      // Total remaining work for tasks with deadline <= D is W.
      // availableTime = D - time
      // requiredFreq = W / availableTime (scaled by baseFreq)
      // clamp between baseFreq and maxFreq
      let time = 0;
      while (time < T) {
        const arrived = pending.filter(p => p.arrival <= time && p.remaining > 0);
        if (arrived.length === 0) {
          timeline.push({ time, running: null, freq: 0 });
          time++;
          continue;
        }
        const earliestDeadline = Math.min(...arrived.map(a => a.deadline));
        const windowEnd = Math.min(earliestDeadline, T);
        const availTime = Math.max(0.00001, windowEnd - time); // prevent div0
        // compute total work for tasks with deadline <= earliestDeadline AND are arrived
        const workGroup = pending.filter(p => p.remaining > 0 && p.arrival <= time && p.deadline <= earliestDeadline);
        let totalWork = workGroup.reduce((s,p)=> s + p.remaining, 0);
        if (totalWork === 0) {
          // nothing due here, fallback to single-task EDF step
          arrived.sort((a,b) => a.deadline - b.deadline);
          const curr = arrived[0];
          const exec = baseFreq;
          curr.remaining = Math.max(0, curr.remaining - exec);
          timeline.push({ time, running: curr.id, freq: baseFreq });
          time++;
          continue;
        }
        // required frequency (workunits per timetick). We treat baseFreq as 1 unit/sec baseline.
        let requiredFreq = (totalWork / availTime);
        // scale to actual frequency range
        requiredFreq = clamp(requiredFreq, baseFreq, maxFreq);
        // simulate one tick at requiredFreq: we assume we can divide work across tasks in EDF order
        let remainingExec = requiredFreq;
        // pick EDF among workGroup
        const workOrdered = workGroup.slice().sort((a,b) => a.deadline - b.deadline || a.arrival - b.arrival);
        for (const w of workOrdered) {
          if (remainingExec <= 0) break;
          const take = Math.min(w.remaining, remainingExec);
          w.remaining = Math.max(0, w.remaining - take);
          remainingExec -= take;
          // sync back to pending
          const idx = pending.findIndex(p => p.id === w.id);
          if (idx >= 0) pending[idx].remaining = w.remaining;
        }
        // Which task to label as 'running' for this tick? Choose earliest-deadline still with progress (or first arrived)
        const still = pending.filter(p => p.arrival <= time && p.remaining < p.burst && p.burst > 0); // those we made progress on
        const labelTask = still.length ? still[0].id : (workOrdered[0] ? workOrdered[0].id : arrived[0].id);
        timeline.push({ time, running: labelTask, freq: requiredFreq });
        time++;
      }
    }

    // compute energy: E = k * sum(freq^3 * dt) where dt =1
    const energy = timeline.reduce((s, e) => s + kFactor * Math.pow(e.freq || 0, 3), 0);
    const busy = timeline.filter(t => t.running != null).length;
    const utilization = timeline.length ? (busy / timeline.length) : 0;

    // convert timeline to intervals for Gantt
    const intervals = [];
    for (let i = 0; i < timeline.length; i++) {
      const t = timeline[i];
      if (intervals.length === 0) {
        intervals.push({ start: t.time, end: t.time + 1, id: t.running, freq: t.freq });
      } else {
        const last = intervals[intervals.length - 1];
        if (last.id === t.running && Math.abs((last.freq || 0) - (t.freq || 0)) < 1e-9) {
          last.end = t.time + 1;
        } else {
          intervals.push({ start: t.time, end: t.time + 1, id: t.running, freq: t.freq });
        }
      }
    }

    setResult({ timeline, energy, utilization, intervals });
    setPlayIndex(0);
    setPlaying(false);
  }

  // export CSV for timeline
  const exportCSV = () => {
    if (!result) return alert("Run simulation first");
    const rows = [["time", "task", "freq"]];
    for (const t of result.timeline) rows.push([t.time, t.running === null ? "idle" : `T${t.running}`, t.freq.toFixed ? (t.freq||0).toFixed(3) : (t.freq||0)]);
    const csv = rows.map(r => r.join(",")).join("\n");
    download("timeline.csv", csv);
  };

  const exportJSON = () => {
    if (!result) return alert("Run simulation first");
    download("timeline.json", JSON.stringify(result, null, 2));
  };

  // animated playback
  useEffect(() => {
    if (!result) return;
    if (!playing) {
      if (playRef.current) clearInterval(playRef.current);
      return;
    }
    playRef.current = setInterval(() => {
      setPlayIndex(i => {
        if (!result) return 0;
        if (i >= result.timeline.length - 1) {
          clearInterval(playRef.current);
          setPlaying(false);
          return i;
        }
        return i + 1;
      });
    }, tickMs);
    return () => clearInterval(playRef.current);
  }, [playing, result, tickMs]);

  // small helpers for UI
  const quickPreset = (which) => {
    resetSim();
    if (which === "demo1") {
      setTasks([
        { id:1, name:"T1", arrival:0, burst:3, deadline:8 },
        { id:2, name:"T2", arrival:1, burst:2, deadline:6 },
        { id:3, name:"T3", arrival:2, burst:2, deadline:9 }
      ]);
    } else if (which === "mobile") {
      setTasks([
        { id:1, name:"UI", arrival:0, burst:1, deadline:5 },
        { id:2, name:"Sync", arrival:1, burst:4, deadline:12 },
        { id:3, name:"Sensor", arrival:2, burst:2, deadline:6 }
      ]);
    }
  };

  // render
  return (
    <div style={styles.app}>
      <header style={styles.header}>
        <h1 style={{margin:0}}>⚡ Energy-Efficient CPU Scheduler</h1>
        <div style={styles.headerSub}>EDF &amp; Energy-aware E-EDF — DVFS model demo</div>
      </header>

      <main style={styles.container}>
        <section style={styles.panel}>
          <h3 style={styles.h3}>Tasks</h3>
          <div style={{display:"flex", gap:8, flexWrap:"wrap"}}>
            <input placeholder="Name" value={name} onChange={e=>setName(e.target.value)} style={styles.inputSmall}/>
            <input placeholder="Arrival" value={arrival} onChange={e=>setArrival(e.target.value)} style={styles.inputSmall} type="number"/>
            <input placeholder="Burst" value={burst} onChange={e=>setBurst(e.target.value)} style={styles.inputSmall} type="number"/>
            <input placeholder="Deadline" value={deadline} onChange={e=>setDeadline(e.target.value)} style={styles.inputSmall} type="number"/>
            <button onClick={addTask} style={styles.btn}>Add</button>
            <button onClick={()=>{setName("");setArrival("");setBurst("");setDeadline("")}} style={styles.btnAlt}>Clear</button>
          </div>

          <div style={{marginTop:12}}>
            <table style={styles.table}>
              <thead>
                <tr><th>Task</th><th>Arrival</th><th>Burst</th><th>Deadline</th><th></th></tr>
              </thead>
              <tbody>
                {tasks.length===0 ? <tr><td colSpan={5} style={{textAlign:"center",color:"#666"}}>No tasks defined</td></tr> :
                  tasks.map(t=>(
                    <tr key={t.id}>
                      <td>{t.name}</td>
                      <td>{t.arrival}</td>
                      <td>{t.burst}</td>
                      <td>{t.deadline}</td>
                      <td><button onClick={()=>removeTask(t.id)} style={styles.removeBtn}>✕</button></td>
                    </tr>
                  ))
                }
              </tbody>
            </table>
          </div>

          <div style={{marginTop:12, display:"flex", gap:10, flexWrap:"wrap", alignItems:"center"}}>
            <label style={styles.label}>Algorithm:
              <select value={algorithm} onChange={e=>{setAlgorithm(e.target.value); resetSim();}} style={styles.select}>
                <option value="E-EDF">E-EDF (Energy-aware EDF)</option>
                <option value="EDF">EDF (Baseline)</option>
              </select>
            </label>

            <label style={styles.label}>Horizon:
              <input type="number" value={horizon} onChange={e=>setHorizon(Number(e.target.value))} style={styles.inputTiny}/>
            </label>

            <label style={styles.label}>Base Freq:
              <input type="number" step="0.1" value={baseFreq} onChange={e=>setBaseFreq(Number(e.target.value))} style={styles.inputTiny}/>
            </label>

            <label style={styles.label}>Max Freq:
              <input type="number" step="0.1" value={maxFreq} onChange={e=>setMaxFreq(Number(e.target.value))} style={styles.inputTiny}/>
            </label>

            <label style={styles.label}>k:
              <input type="number" step="0.1" value={kFactor} onChange={e=>setKFactor(Number(e.target.value))} style={styles.inputTiny}/>
            </label>

            <button onClick={simulate} style={styles.btnPrimary}>Run Simulation</button>
            <button onClick={()=>{setTasks([]); resetSim();}} style={styles.btnAlt}>Reset</button>
          </div>

          <div style={{marginTop:10, display:"flex", gap:8}}>
            <button onClick={()=>quickPreset("demo1")} style={styles.preset}>Load Demo</button>
            <button onClick={()=>quickPreset("mobile")} style={styles.preset}>Mobile Preset</button>
            <div style={{marginLeft:8, color:"#666", fontSize:13}}>Tip: Use E-EDF to see energy savings by short bursts at higher freq.</div>
          </div>
        </section>

        <section style={{...styles.panel, flex:1}}>
          <h3 style={styles.h3}>Results & Visualization</h3>

          {!result && <div style={{padding:20,color:"#666"}}>No simulation yet. Configure tasks and click <b>Run Simulation</b>.</div>}

          {result && (
            <>
              <div style={{display:"flex", gap:12, alignItems:"center", flexWrap:"wrap"}}>
                <div style={styles.stat}><div style={styles.statLabel}>Total Energy</div><div style={styles.statValue}>{result.energy.toFixed(3)}</div></div>
                <div style={styles.stat}><div style={styles.statLabel}>Utilization</div><div style={styles.statValue}>{(result.utilization*100).toFixed(1)}%</div></div>
                <div style={styles.stat}><div style={styles.statLabel}>Ticks</div><div style={styles.statValue}>{result.timeline.length}</div></div>

                <div style={{marginLeft:"auto", display:"flex", gap:8}}>
                  <button onClick={()=>{ setPlayIndex(0); setPlaying(true); }} style={styles.playBtn}>Play</button>
                  <button onClick={()=>setPlaying(false)} style={styles.playBtn}>Pause</button>
                  <button onClick={()=>{ setPlayIndex(i=>clamp(i-1,0,(result.timeline.length-1))); setPlaying(false); }} style={styles.playSmall}>Prev</button>
                  <button onClick={()=>{ setPlayIndex(i=>clamp(i+1,0,(result.timeline.length-1))); setPlaying(false); }} style={styles.playSmall}>Next</button>

                  <select value={tickMs} onChange={e=>setTickMs(Number(e.target.value))} style={styles.selectSmall}>
                    <option value={600}>Slow</option>
                    <option value={400}>Normal</option>
                    <option value={150}>Fast</option>
                  </select>

                  <button onClick={exportCSV} style={styles.btnAlt}>Export CSV</button>
                  <button onClick={exportJSON} style={styles.btnAlt}>Export JSON</button>
                </div>
              </div>

              {/* Gantt SVG */}
              <div style={{marginTop:14, overflowX:"auto", paddingBottom:8}}>
                <Gantt timeline={result.timeline} intervals={result.intervals} playIndex={playIndex}/>
              </div>

              {/* detailed table (show highlighted row at playIndex) */}
              <div style={{marginTop:12}}>
                <table style={styles.table}>
                  <thead>
                    <tr><th>t</th><th>Task</th><th>Freq</th></tr>
                  </thead>
                  <tbody>
                    {result.timeline.map((t,i)=>(
                      <tr key={i} style={i===playIndex ? {background:"#f0f8ff"} : {}}>
                        <td>{t.time}</td>
                        <td>{t.running === null ? "idle" : `T${t.running}`}</td>
                        <td>{(t.freq||0).toFixed(3)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </section>
      </main>

      <footer style={styles.footer}>
        <div>Built for demo — integrate with platform DVFS for real hardware.</div>
      </footer>
    </div>
  );
}

// Gantt component
function Gantt({ timeline, intervals, playIndex }) {
  if (!timeline) return null;
  const widthPerTick = 28;
  const height = 80;
  const totalWidth = timeline.length * widthPerTick;
  return (
    <svg width={Math.max(600, totalWidth)} height={height}>
      {/* time axis */}
      {timeline.map((t,i)=>(
        <g key={i}>
          <rect x={i*widthPerTick} y={0} width={widthPerTick} height={20} fill={i%2===0 ? "#fafafa": "#fff"} stroke="#eee"/>
          <text x={i*widthPerTick + widthPerTick/2} y={14} fontSize={10} textAnchor="middle" fill="#666">{t.time}</text>
        </g>
      ))}
      {/* intervals */}
      {intervals.map((iv, idx) => {
        const x = iv.start * widthPerTick;
        const w = (iv.end - iv.start) * widthPerTick;
        const label = iv.id === null ? "idle" : `T${iv.id} @${iv.freq ? iv.freq.toFixed(2) : "0"}`;
        const color = iv.id === null ? "#f3f4f6" : `hsl(${(iv.id * 67) % 360} 65% 70%)`;
        return (
          <g key={idx}>
            <rect x={x} y={26} width={w} height={28} rx={6} fill={color} stroke="#cbd5e1"/>
            <text x={x + w/2} y={44} fontSize={12} textAnchor="middle" fill="#111">{label}</text>
          </g>
        );
      })}
      {/* play marker */}
      {typeof playIndex === "number" && playIndex >= 0 && playIndex < timeline.length && (
        <g>
          <rect x={playIndex * widthPerTick} y={56} width={2} height={20} fill="#ff4d4f"/>
        </g>
      )}
    </svg>
  );
}

// styles
const styles = {
  app: { fontFamily: "Inter, Roboto, Arial, sans-serif", background:"#f5f7fb", minHeight:"100vh", color:"#111" },
  header: { padding:20, borderBottom:"1px solid #e6eef8", background:"#fff", boxShadow:"0 1px 0 rgba(20,30,60,0.02)" },
  headerSub: { color:"#666", marginTop:6 },
  container: { display:"flex", gap:18, padding:20, alignItems:"flex-start", flexWrap:"wrap" },
  panel: { background:"#fff", padding:16, borderRadius:12, boxShadow:"0 6px 18px rgba(20,30,60,0.04)", minWidth:320, width:420 },
  h3: { marginTop:0, marginBottom:8 },
  inputSmall: { padding:8, borderRadius:8, border:"1px solid #dfe9f4", width:110 },
  btn: { padding:"8px 12px", borderRadius:8, background:"#444", color:"#fff", border:"none", cursor:"pointer" },
  btnAlt: { padding:"8px 12px", borderRadius:8, background:"#fafafa", border:"1px solid #e6eef8", cursor:"pointer" },
  btnPrimary: { padding:"8px 14px", borderRadius:8, background:"#0066ff", color:"#fff", border:"none", cursor:"pointer" },
  preset: { padding:"6px 10px", borderRadius:8, background:"#f2f8ff", border:"1px solid #d8e8ff", cursor:"pointer" },
  table: { width:"100%", borderCollapse:"collapse", marginTop:8 },
  removeBtn: { padding:"4px 8px", borderRadius:6, background:"#ffecec", border:"1px solid #ffd2d2", cursor:"pointer" },
  label: { display:"flex", alignItems:"center", gap:6, fontSize:13 },
  select: { padding:6, borderRadius:8, marginLeft:8 },
  selectSmall: { padding:6, borderRadius:8, marginLeft:8 },
  inputTiny: { width:68, padding:6, marginLeft:6, borderRadius:8 },
  stat: { padding:10, borderRadius:8, background:"#fbfcff", border:"1px solid #eef6ff", minWidth:120 },
  statLabel: { fontSize:12, color:"#666" },
  statValue: { fontSize:18, fontWeight:700 },
  playBtn: { padding:"8px 12px", background:"#0b74de", color:"#fff", borderRadius:8, border:"none", cursor:"pointer" },
  playSmall: { padding:"6px 8px", background:"#f5f7fa", borderRadius:6, border:"1px solid #e6eef8", cursor:"pointer" },
  footer: { padding:12, color:"#666", textAlign:"center", marginTop:12 }
};
