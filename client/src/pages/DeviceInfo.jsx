import { useEffect, useState } from "react";
import { onValue, ref } from "firebase/database";
import { firebaseDatabase } from "@/lib/firebase";

const sensors = [
  ["rainSensor", "Rainfall"],
  ["soilSensor", "Soil Moisture"],
  ["tiltSensor", "Tilt"],
  ["vibrationSensor", "Vibration"],
];

export default function DeviceInfo() {
  const deviceId = window.location.pathname.split("/").filter(Boolean).pop();
  const [device, setDevice] = useState(null);
  const [sensorData, setSensorData] = useState({});
  useEffect(() => {
    const stopDevice = onValue(ref(firebaseDatabase, `monitoringDevices/${deviceId}`), (snapshot) => setDevice(snapshot.val()));
    const stopSensors = onValue(ref(firebaseDatabase, `sensors/${deviceId}`), (snapshot) => setSensorData(snapshot.val() || {}));
    return () => { stopDevice(); stopSensors(); };
  }, [deviceId]);
  if (!device) return <main className="min-h-screen bg-[#f6fbf7] p-8 text-center text-[#52635a]">Loading device information…</main>;
  return <main className="min-h-screen bg-[#f6fbf7] p-6 text-[#27352f] sm:p-12"><section className="mx-auto max-w-2xl rounded-2xl bg-white p-6 shadow-sm"><p className="text-xs font-bold uppercase tracking-widest text-[#087442]">SlopeSense device</p><h1 className="mt-2 text-2xl font-extrabold">{device.assignedLocation || device.name || deviceId}</h1><p className="mt-1 font-mono text-sm text-[#64748b]">{deviceId}</p><div className="mt-6 grid gap-3 sm:grid-cols-2">{sensors.map(([key, label]) => { const reading = sensorData?.[key]?.latest || {}; return <article key={key} className="rounded-xl border border-[#dfe7e1] p-4"><h2 className="font-bold">{label}</h2><p className="mt-2 text-xl font-extrabold text-[#087442]">{reading.value ?? reading.rawValue ?? reading.soilMoisturePercent ?? reading.tiltChange ?? "—"}</p><p className="text-xs text-[#64748b]">{reading.level || reading.status || "Latest reading"}</p></article>; })}</div></section></main>;
}
