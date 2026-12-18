import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  confirmPasswordReset,
  EmailAuthProvider,
  onAuthStateChanged,
  reauthenticateWithCredential,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signOut,
  updatePassword,
  updateProfile,
  verifyPasswordResetCode,
} from "firebase/auth";
import {
  Activity,
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Bell,
  Calendar,
  CalendarDays,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Clock,
  CloudRain,
  Droplet,
  Eye,
  FileText,
  Home as HomeIcon,
  Hourglass,
  Info,
  LayoutDashboard,
  Lock,
  LogIn,
  LogOut,
  Mail,
  MapPin,
  Menu,
  Megaphone,
  Mountain,
  MoreVertical,
  Search,
  Send,
  Settings,
  Shield,
  ShieldCheck,
  Trash2,
  UserCheck,
  UserRound,
  Users,
  TriangleAlert,
  Waves,
  Wind,
  X,
  XCircle,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import { get, onValue, push, ref as dbRef, set, update } from "firebase/database";
import { SectionPulseIcon } from "@/components/DashboardIcons";
import DotField from "@/components/DotField";
import { firebaseAuth, firebaseDatabase } from "@/lib/firebase";

function richTextToPlainText(value = "") {
  return String(value)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\s*li\b[^>]*>/gi, "\n• ")
    .replace(/<\s*\/li\s*>/gi, "")
    .replace(/<\s*\/p\s*>/gi, "\n")
    .replace(/<\s*\/div\s*>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function cleanNotificationDescription(value = "") {
  return richTextToPlainText(value).replace(/\s•\s[A-Za-z0-9_-]{20,}$/g, " • Reported by Resident");
}

const dashboardIcons = {
  warning: "/dashboard-icons/Warning.png",
  alerts: "/dashboard-icons/Active Alert.png",
  sensor: "/dashboard-icons/sensor status.png",
  reports: "/dashboard-icons/reports.png",
  soil: "/dashboard-icons/soilmoisture.png",
  rain: "/dashboard-icons/rain.png",
  stable: "/dashboard-icons/stable.png",
  vibration: "/dashboard-icons/vibration.png",
  alertCritical: "/dashboard-icons/alert-critical.png",
  alertWarning: "/dashboard-icons/alert-warning.png",
  alertInfo: "/dashboard-icons/alert-info.png",
  alertResolved: "/dashboard-icons/alert-resolved.png",
};

const getDetectionState = (sensor = {}, candidateFields = []) => {
  for (const field of candidateFields) {
    const raw = sensor[field];
    if (raw === undefined || raw === null || raw === "") continue;

    if (typeof raw === "boolean") return raw;

    const normalized = String(raw).trim().toLowerCase();
    if (["1", "true", "yes", "detected", "active", "warning", "tilt detected", "vibration detected"].includes(normalized)) {
      return true;
    }
    if (["0", "false", "no", "normal", "stable", "clear"].includes(normalized)) {
      return false;
    }

    const numericValue = Number(raw);
    if (!Number.isNaN(numericValue)) {
      return numericValue > 0;
    }
  }

  return false;
};

const SENSOR_HEARTBEAT_TIMEOUT_MS = 10 * 60 * 1000;

const getSensorTimestamp = (sensor = {}) => {
  for (const raw of [sensor.updatedAt, sensor.receivedAt, sensor.timestamp]) {
    if (raw === undefined || raw === null || raw === "") continue;

    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric > 0) {
      // Ignore MCU uptime values (for example Arduino millis()), which are
      // not wall-clock timestamps and would otherwise look misleadingly new.
      const timestamp = numeric < 100000000000 ? numeric * 1000 : numeric;
      if (timestamp >= Date.UTC(2020, 0, 1)) return timestamp;
      continue;
    }

    const parsed = Date.parse(String(raw));
    if (Number.isFinite(parsed) && parsed >= Date.UTC(2020, 0, 1)) return parsed;
  }

  return 0;
};

const isSensorOffline = (sensor = {}) => {
  if (!sensor || Object.keys(sensor).length === 0) return true;

  // lastSeenAt is the browser receipt time fallback for firmware that sends
  // uptime instead of an epoch timestamp.
  const lastSeenAt = getSensorTimestamp(sensor) || Number(sensor.lastSeenAt);
  return !Number.isFinite(lastSeenAt) || lastSeenAt <= 0 || Date.now() - lastSeenAt > SENSOR_HEARTBEAT_TIMEOUT_MS;
};

const defaultSensorThresholds = { soilAdvisory: 60, soilWarning: 75, soilEvacuation: 90, rainAdvisory: 301, rainTrigger: 601, rainEvacuation: 801, tiltAdvisory: 2, tiltWarning: 5, tiltEvacuation: 10, vibrationAdvisory: 300, vibrationWarning: 600, vibrationEvacuation: 800 };

const getThresholdState = (value, advisory, warning, evacuation) => value >= evacuation ? "DANGER" : value >= warning ? "WARNING" : value >= advisory ? "CAUTION" : "NORMAL";
const getRainState = (value, thresholds) => getThresholdState(value, thresholds.rainAdvisory, thresholds.rainTrigger, thresholds.rainEvacuation);
const getRainLabel = (state) => ({ NORMAL: "Dry", CAUTION: "Light rain", WARNING: "Moderate rain", DANGER: "Heavy rain" }[state] ?? "Dry");

const hasNumericReading = (value) =>
  value !== undefined && value !== null && value !== "" && Number.isFinite(Number(value));

const formatSensorUpdateTime = (sensor = {}) => {
  const timestamp = getSensorTimestamp(sensor) || Number(sensor.lastSeenAt);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "Last update unavailable";
  return new Date(timestamp).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
};

const buildSensorData = (liveSensors = {}, thresholds = defaultSensorThresholds) => {
  const soil = liveSensors.soil ?? {};
  const rain = liveSensors.rain ?? {};
  const tilt = liveSensors.tilt ?? {};
  const vibration = liveSensors.vibration ?? {};
  const hasSoilReading = hasNumericReading(soil.moisturePercent);
  const soilMoisture = hasSoilReading ? Number(soil.moisturePercent) : null;
  const rainADC = Number(rain.rawValue ?? rain.rainRawValue ?? rain.value ?? 0);
  const soilDanger = Math.min(100, thresholds.soilWarning + 10);
  const soilState = hasSoilReading
    ? getThresholdState(soilMoisture, Math.max(0, thresholds.soilWarning - 30), thresholds.soilWarning, soilDanger)
    : "OFFLINE";
  const rainState = getRainState(rainADC, thresholds);
  const soilWarning = hasSoilReading && soilState !== "NORMAL";
  const rainWarning = rainState !== "NORMAL";
  const tiltDetected = getDetectionState(tilt, ["tiltDetected", "detected", "level", "value", "status"]);
  const vibrationDetected = getDetectionState(vibration, ["vibrationDetected", "detected", "level", "value", "status"]);
  // Tilt and vibration are event detectors: once movement is detected, the
  // card should indicate caution rather than escalate the label to danger.
  const tiltState = tiltDetected ? "CAUTION" : "NORMAL";
  const vibrationState = vibrationDetected ? "CAUTION" : "NORMAL";
  const soilOffline = isSensorOffline(soil) || !hasSoilReading;
  const rainOffline = isSensorOffline(rain);
  const tiltOffline = isSensorOffline(tilt);
  const vibrationOffline = isSensorOffline(vibration);

  return [
    {
      id: "soil",
      name: "Soil Moisture",
      code: "Capacitive sensor",
      value: soilOffline ? "—" : `${soilMoisture}%`,
      detail: soilOffline ? "Reading unavailable" : soilWarning ? "High moisture level" : "Current moisture level",
      state: soilOffline ? "OFFLINE" : soilState,
      tone: soilOffline ? "neutral" : "green",
      trend: soilOffline ? "No data" : soilWarning ? "Increasing" : "Stable",
      updated: soilOffline ? "Last update unavailable" : formatSensorUpdateTime(soil),
      icon: Droplet,
    },
    {
      id: "rain",
      name: "Rain Sensor",
      code: "",
      value: rainOffline ? "—" : getRainLabel(rainState),
      reading: rainOffline ? "--" : `${rainADC}`,
      detail: rainOffline ? "Reading unavailable" : "Raw sensor reading (ADC)",
      state: rainOffline ? "OFFLINE" : rainState,
      tone: rainOffline ? "neutral" : "green",
      updated: rainOffline ? "Last update unavailable" : formatSensorUpdateTime(rain),
      icon: CloudRain,
    },
    {
      id: "tilt",
      name: "Tilt Sensor",
      code: "",
      value: tiltOffline ? "—" : tiltDetected ? "Tilt detected" : "Stable",
      detail: tiltOffline ? "Reading unavailable" : tiltDetected ? "Movement requires attention" : "No tilt detected",
      state: tiltOffline ? "OFFLINE" : tiltState,
      tone: tiltOffline ? "neutral" : "green",
      updated: tiltOffline ? "Last update unavailable" : formatSensorUpdateTime(tilt),
      icon: TriangleAlert,
    },
    {
      id: "vibration",
      name: "Vibration Sensor",
      code: "",
      value: vibrationOffline ? "—" : vibrationDetected ? "Vibration detected" : "No vibration",
      detail: vibrationOffline ? "Reading unavailable" : vibrationDetected ? "Movement requires attention" : "No vibration detected",
      state: vibrationOffline ? "OFFLINE" : vibrationState,
      tone: vibrationOffline ? "neutral" : "green",
      updated: vibrationOffline ? "Last update unavailable" : formatSensorUpdateTime(vibration),
      icon: Activity,
    },
  ];
};

const buildMonitoringSensorData = (liveSensors = {}, thresholds = defaultSensorThresholds) => {
  const soil = liveSensors.soil ?? {};
  const rain = liveSensors.rain ?? {};
  const tilt = liveSensors.tilt ?? {};
  const vibration = liveSensors.vibration ?? {};
  const hasSoilReading = hasNumericReading(soil.moisturePercent);
  const soilMoisture = hasSoilReading ? Number(soil.moisturePercent) : null;
  const rainADC = Number(rain.rawValue ?? rain.rainRawValue ?? rain.value ?? 0);
  const soilDanger = Math.min(100, thresholds.soilWarning + 10);
  const soilState = hasSoilReading
    ? getThresholdState(soilMoisture, Math.max(0, thresholds.soilWarning - 30), thresholds.soilWarning, soilDanger)
    : "OFFLINE";
  const rainState = getRainState(rainADC, thresholds);
  const soilWarning = hasSoilReading && soilState !== "NORMAL";
  const rainWarning = rainState !== "NORMAL";
  const tiltDetected = getDetectionState(tilt, ["tiltDetected", "detected", "level", "value", "status"]);
  const vibrationDetected = getDetectionState(vibration, ["vibrationDetected", "detected", "level", "value", "status"]);
  const tiltState = tiltDetected ? "CAUTION" : "NORMAL";
  const vibrationState = vibrationDetected ? "CAUTION" : "NORMAL";
  const soilOffline = isSensorOffline(soil) || !hasSoilReading;
  const rainOffline = isSensorOffline(rain);
  const tiltOffline = isSensorOffline(tilt);
  const vibrationOffline = isSensorOffline(vibration);

  return [
    {
      id: "soil",
      name: "Soil Moisture",
      code: "Moisture reading",
      value: soilOffline ? "—" : `${soilMoisture}%`,
      detail: soilOffline ? "Reading unavailable" : soilWarning ? "High moisture level" : "Current moisture level",
      state: soilOffline ? "OFFLINE" : soilState,
      tone: soilOffline ? "neutral" : "green",
      updated: soilOffline ? "Unavailable" : formatSensorUpdateTime(soil),
    },
    {
      id: "rain",
      name: "Rain Sensor",
      code: "Raw ADC reading",
      value: rainOffline ? "—" : `${rainADC}`,
      detail: rainOffline ? "Reading unavailable" : `${getRainLabel(rainState)} (ADC)`,
      state: rainOffline ? "OFFLINE" : rainState,
      tone: rainOffline ? "neutral" : "green",
      updated: rainOffline ? "Unavailable" : formatSensorUpdateTime(rain),
    },
    {
      id: "tilt",
      name: "Tilt Sensor",
      code: "Movement detection",
      value: tiltOffline ? "—" : tiltDetected ? "Tilt detected" : "Stable",
      detail: tiltOffline ? "Reading unavailable" : tiltDetected ? "Movement requires attention" : "No tilt detected",
      state: tiltOffline ? "OFFLINE" : tiltState,
      tone: tiltOffline ? "neutral" : "green",
      updated: tiltOffline ? "Unavailable" : formatSensorUpdateTime(tilt),
    },
    {
      id: "vibration",
      name: "Vibration Sensor",
      code: "Movement detection",
      value: vibrationOffline ? "—" : vibrationDetected ? "Vibration detected" : "No vibration",
      detail: vibrationOffline ? "Reading unavailable" : vibrationDetected ? "Movement requires attention" : "No vibration detected",
      state: vibrationOffline ? "OFFLINE" : vibrationState,
      tone: vibrationOffline ? "neutral" : "green",
      updated: vibrationOffline ? "Unavailable" : formatSensorUpdateTime(vibration),
    },
  ];
};

const buildRecentReadings = (liveSensors = {}) => {
  const soil = liveSensors.soil ?? {};
  const rain = liveSensors.rain ?? {};
  const tilt = liveSensors.tilt ?? {};
  const vibration = liveSensors.vibration ?? {};
  const hasSoilReading = hasNumericReading(soil.moisturePercent);
  const soilMoisture = hasSoilReading ? Number(soil.moisturePercent) : null;
  const rainADC = Number(rain.rawValue ?? rain.rainRawValue ?? rain.value ?? 0);
  const rainWarning = Number(rainADC) > 0 || String(rain.level ?? "").toLowerCase() !== "dry";
  const soilWarning = hasSoilReading && soilMoisture >= 70;
  const tiltDetected = getDetectionState(tilt, ["tiltDetected", "detected", "value", "level", "status"]);
  const vibrationDetected = getDetectionState(vibration, ["vibrationDetected", "detected", "value", "level", "status"]);
  const formatObservedTime = (sensor) => sensor.receivedAt
    ? new Date(sensor.receivedAt).toLocaleString([], { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" })
    : "Unavailable";
  const soilOffline = isSensorOffline(soil) || !hasSoilReading;

  return [
    {
      time: formatObservedTime(soil),
      sensor: "Soil Moisture",
      reading: soilOffline ? "—" : `${soilMoisture}%`,
      status: soilOffline ? "Reading unavailable" : soilWarning ? "Above threshold" : "Within threshold",
      condition: soilOffline ? "OFFLINE" : soilWarning ? "WARNING" : "NORMAL",
    },
    {
      time: formatObservedTime(rain),
      sensor: "Rain Sensor",
      reading: isSensorOffline(rain) ? "—" : `${rainADC} (ADC)`,
      status: isSensorOffline(rain) ? "Reading unavailable" : rainWarning ? "Rain detected" : "No rainfall",
      condition: isSensorOffline(rain) ? "OFFLINE" : rainWarning ? "WARNING" : "NORMAL",
    },
    {
      time: formatObservedTime(tilt),
      sensor: "Tilt Sensor",
      reading: isSensorOffline(tilt) ? "—" : tiltDetected ? "1 (Detected)" : "0 (Stable)",
      status: isSensorOffline(tilt) ? "Reading unavailable" : tiltDetected ? "Tilt detected" : "No tilt detected",
      condition: isSensorOffline(tilt) ? "OFFLINE" : tiltDetected ? "WARNING" : "NORMAL",
    },
    {
      time: formatObservedTime(vibration),
      sensor: "Vibration Sensor",
      reading: isSensorOffline(vibration) ? "—" : vibrationDetected ? "1 (Detected)" : "0 (No vibration)",
      status: isSensorOffline(vibration) ? "Reading unavailable" : vibrationDetected ? "Vibration detected" : "No vibration detected",
      condition: isSensorOffline(vibration) ? "OFFLINE" : vibrationDetected ? "WARNING" : "NORMAL",
    },
  ];
};

const pageMeta = {
  dashboard: ["Dashboard Overview", "Real-time overview of slope conditions and recent activities."],
  sensors: ["Sensor Monitoring", "Real-time monitoring of environmental conditions from slope monitoring sensors."],
  alerts: ["Alerts", "View important changes in monitored slope conditions."],
  incidents: ["Incident Reports", "View and manage all incident reports submitted by residents."],
  announcements: ["Safety Announcements", "Create, manage, and publish safety announcements to keep the community informed."],
  profile: ["Profile", "Manage your BDRRMC account and dashboard preferences."],
};

function Logo({ small = false, stacked = false }) {
  if (stacked) {
    return (
      <div className="flex flex-col items-center text-center">
        <div className="relative h-36 w-64 overflow-hidden sm:h-44 sm:w-72">
          <img
            src="/SlopeSenseLogo.png"
            alt="SlopeSense logo"
            className="absolute left-1/2 top-1/2 h-auto w-full max-w-none -translate-x-1/2 -translate-y-[48%] mix-blend-multiply"
          />
        </div>
        <div className="mt-3 text-4xl sm:text-5xl font-black tracking-tight text-[#006b37]">
          SlopeSense
        </div>
        <div className="mt-2 text-lg sm:text-xl font-bold tracking-tight text-[#334155]">
          BDRRMC Dashboard
        </div>
      </div>
    );
  }
  return (
    <div className={`flex items-center ${small ? "gap-2.5" : "gap-3"}`}>
      <img
        src="/SlopeSenseLogo.jpg"
        alt="SlopeSense logo"
        className={`${small ? "h-9 w-12" : "h-11 w-14"} shrink-0 object-contain mix-blend-multiply`}
      />
      <div className="leading-tight">
        <div className={`${small ? "text-base font-black text-[#006b37]" : "text-[1.1rem] font-extrabold uppercase text-[#09633b]"} tracking-tight`}>
          SlopeSense
        </div>
        <div className={`${small ? "text-[0.68rem] font-bold text-[#475569]" : "text-[0.48rem] font-bold text-[#1d2f28]"}`}>
          BDRRMC Dashboard
        </div>
      </div>
    </div>
  );
}

function ToneIcon({ type = "info", size = 17 }) {
  const styles = { amber: "bg-[#fff1d5] text-[#d99000]", blue: "bg-[#e2efff] text-[#2c78ca]", purple: "bg-[#f1e6ff] text-[#814bd1]", red: "bg-[#ffe4e8] text-[#df3d56]", green: "bg-[#e1f6e8] text-[#198b4f]", info: "bg-[#e4efff] text-[#2874cf]" };
  const Icon = type === "amber" ? AlertTriangle : type === "blue" ? CloudRain : type === "purple" ? TriangleAlert : type === "red" ? Activity : type === "green" ? Droplet : Info;
  return <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-full ${styles[type] || styles.info}`}><Icon size={size} strokeWidth={2} /></span>;
}

function MetricCard({ icon: Icon, customIcon, tone, label, value, sub, action, onAction }) {
  const toneStyles = {
    amber: "bg-[#f8f5e9] text-[#7a6a37]",
    blue: "bg-[#eaf7ee] text-[#276749]",
    purple: "bg-[#eaf7ee] text-[#276749]",
    red: "bg-[#fdeeed] text-[#e02424]",
    green: "bg-[#eaf7ee] text-[#0e7b42]",
    neutral: "bg-[#f1f5f9] text-[#64748b]",
  };
  const valueStyles = {
    amber: "text-[#27352f]",
    blue: "text-[#27352f]",
    purple: "text-[#27352f]",
    red: "text-[#e02424]",
    green: "text-[#27352f]",
    neutral: "text-[#475569]",
  };

  return (
    <div className="dashboard-card flex min-h-[176px] flex-col p-5">
      <div className="dashboard-eyebrow">{label}</div>
      <div className="mt-4 flex min-w-0 items-center gap-3">
        {customIcon ? (
          customIcon
        ) : Icon ? (
          <span className={`grid h-12 w-12 shrink-0 place-items-center rounded-full ${toneStyles[tone] || toneStyles.blue}`}>
            <Icon size={24} strokeWidth={2.2} />
          </span>
        ) : null}
        <div className="min-w-0">
          <div className={`whitespace-nowrap text-2xl font-extrabold leading-tight tracking-tight ${valueStyles[tone] || valueStyles.blue}`}>
            {value}
          </div>
          <p className="mt-1 max-w-[185px] text-xs leading-4 text-[#526057]">{sub}</p>
        </div>
      </div>
      {action && (
        <button onClick={onAction} className="mt-auto inline-flex items-center gap-1.5 pt-4 text-xs font-bold text-[#087442] hover:text-[#005c2e] hover:underline">
          {action}
          <ChevronRight size={14} />
        </button>
      )}
    </div>
  );
}

function SensorCard({ sensor }) {
  let iconElement;
  if (sensor.id === "soil" || sensor.name.includes("Soil") || sensor.name.includes("SOIL")) {
    iconElement = (
      <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-[#eaf7ee]">
        <img src={dashboardIcons.soil} alt="Soil Moisture" className="dashboard-sensor-icon h-6 w-6 object-contain" />
      </span>
    );
  } else if (sensor.id === "rain" || sensor.name.includes("Rain") || sensor.name.includes("RAIN")) {
    iconElement = (
      <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-[#eaf7ee]">
        <img src={dashboardIcons.rain} alt="Rain" className="dashboard-sensor-icon h-6 w-6 object-contain" />
      </span>
    );
  } else if (sensor.id === "tilt" || sensor.name.includes("Tilt") || sensor.name.includes("TILT")) {
    iconElement = (
      <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-[#eaf7ee]">
        <img src={dashboardIcons.stable} alt="Tilt" className="dashboard-sensor-icon h-5 w-5 object-contain" />
      </span>
    );
  } else {
    iconElement = (
      <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-[#eaf7ee]">
        <img src={dashboardIcons.vibration} alt="Vibration" className="dashboard-sensor-icon h-6 w-6 object-contain" />
      </span>
    );
  }

  const isRain = sensor.id === "rain" || sensor.name.includes("RAIN") || sensor.name.includes("Rain");

  return (
    <div className="dashboard-card flex min-h-[224px] flex-col p-5">
      <div className="flex items-center gap-3">
        {iconElement}
        <div className="min-w-0">
          <div className="truncate text-sm font-bold text-[#26352e]">
            {sensor.name}
          </div>
          {sensor.code && <div className="mt-0.5 text-xs text-[#77847c]">{sensor.code}</div>}
        </div>
      </div>

      <div className="mt-5 min-h-[64px]">
        {isRain ? (
          <div>
            <div className={`text-lg font-extrabold leading-tight ${sensor.state === "OFFLINE" ? "text-[#64748b]" : "text-[#27352f]"}`}>
              {sensor.value}
            </div>
            <div className="mt-0.5 text-xs text-[#55645b]">{sensor.detail}</div>
            {sensor.state !== "OFFLINE" && <div className="mt-0.5 text-base font-bold text-[#27352f]">{sensor.reading}</div>}
          </div>
        ) : sensor.id === "soil" || sensor.name.includes("Soil") ? (
          <div>
            <div className={`text-2xl font-extrabold leading-tight ${sensor.state === "OFFLINE" ? "text-[#64748b]" : "text-[#27352f]"}`}>
              {sensor.value}
            </div>
            <div className="mt-1 text-xs text-[#55645b]">{sensor.detail}</div>
          </div>
        ) : (
          <div>
            <div
              className={`text-lg font-extrabold leading-tight ${
                sensor.state === "OFFLINE"
                  ? "text-[#64748b]"
                  : "text-[#27352f]"
              }`}
            >
              {sensor.value}
            </div>
            <div className="mt-1 text-xs text-[#55645b]">{sensor.detail}</div>
          </div>
        )}
      </div>

      <div className="mb-4 mt-3">
        <span
          className={`status-badge ${
            sensor.state === "OFFLINE"
              ? "bg-[#f1f5f9] text-[#475569] ring-1 ring-inset ring-[#cbd5e1]"
              : sensor.state === "WARNING"
              ? "bg-[#f8f5e9] text-[#554d35] ring-1 ring-inset ring-[#ded5b5]"
              : sensor.state === "DANGER"
              ? "bg-[#fff1f2] text-[#b42318] ring-1 ring-inset ring-[#f3b4b9]"
              : sensor.state === "CAUTION"
              ? "bg-[#fff8e6] text-[#a16207] ring-1 ring-inset ring-[#f3d48a]"
              : "bg-[#eaf7ee] text-[#15803d]"
          }`}
        >
          {sensor.state}
        </span>
      </div>

      <div className="mt-auto flex items-center justify-between border-t border-[#eef1ee] pt-3 text-xs text-[#718078]">
        {sensor.trend ? (
          <span className="flex items-center gap-1 font-semibold text-[#0e7b42]">
            <ArrowUp size={13} strokeWidth={2.5} /> {sensor.trend}
          </span>
        ) : (
          <span />
        )}
        <span className="font-medium text-[#718078]">{sensor.state === "OFFLINE" ? "Last update unavailable" : (sensor.updated || "Last update unavailable")}</span>
      </div>
    </div>
  );
}

function TableHeader({ children }) { return <div className="grid grid-cols-[1.55fr_1.05fr_1.05fr_0.8fr_0.7fr] gap-3 border-b border-[#e5e9e6] px-4 py-3 text-[0.58rem] font-extrabold uppercase tracking-[0.08em] text-[#7c8881]">{children}</div>; }

function SensorLegend() {
  const guides = [
    ["soil", "Soil Moisture", "Percentage of water content in soil.", "bg-[#eaf7ee]"],
    ["rain", "Rain Sensor", "Measures rainfall using a raw ADC reading.", "bg-[#eaf7ee]"],
    ["stable", "Tilt Sensor", "Detects changes in slope position.", "bg-[#eaf7ee]"],
    ["vibration", "Vibration Sensor", "Detects ground vibration events.", "bg-[#eaf7ee]"],
  ];

  return (
    <section className="dashboard-card p-5 sm:p-6">
      <h2 className="dashboard-section-title">
        Sensor Guide
      </h2>
      <div className="mt-5 space-y-4">
        {guides.map(([iconKey, name, detail, bgClass]) => (
          <div key={name} className="flex items-center gap-3.5">
            <span className={`grid h-10 w-10 shrink-0 place-items-center rounded-full ${bgClass}`}>
              <img src={dashboardIcons[iconKey]} alt={name} className="dashboard-sensor-icon h-6 w-6 object-contain" />
            </span>
            <div className="text-xs leading-5">
              <span className="font-bold text-[#1e293b]">{name}:</span>{" "}
              <span className="text-[#64748b]">{detail}</span>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

function MonitoringSensorCard({ sensor }) {
  let iconElement;
  if (sensor.id === "soil") {
    iconElement = (
      <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-[#eaf7ee]">
        <img src={dashboardIcons.soil} alt="Soil Moisture" className="dashboard-sensor-icon h-6 w-6 object-contain" />
      </span>
    );
  } else if (sensor.id === "rain") {
    iconElement = (
      <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-[#eaf7ee]">
        <img src={dashboardIcons.rain} alt="Rain" className="dashboard-sensor-icon h-6 w-6 object-contain" />
      </span>
    );
  } else if (sensor.id === "tilt") {
    iconElement = (
      <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-[#eaf7ee]">
        <img src={dashboardIcons.stable} alt="Tilt" className="dashboard-sensor-icon h-5 w-5 object-contain" />
      </span>
    );
  } else {
    iconElement = (
      <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-[#eaf7ee]">
        <img src={dashboardIcons.vibration} alt="Vibration" className="dashboard-sensor-icon h-6 w-6 object-contain" />
      </span>
    );
  }

  return (
    <div className="dashboard-card flex min-h-[220px] flex-col p-5">
      <div className="flex items-center gap-3">
        {iconElement}
        <div className="min-w-0">
          <div className="truncate text-sm font-bold text-[#26352e]">
            {sensor.name}
          </div>
          <div className="mt-0.5 text-xs text-[#77847c]">{sensor.code}</div>
        </div>
      </div>

      <div className="mt-5 min-h-[62px]">
        <div
          className={`text-2xl font-extrabold leading-tight ${
            sensor.state === "OFFLINE"
              ? "text-[#64748b]"
              : "text-[#27352f]"
          }`}
        >
          {sensor.value}
        </div>
        <div className="mt-1 text-xs text-[#55645b]">{sensor.detail}</div>
      </div>

      <div className="mb-4 mt-3">
        <span
          className={`status-badge ${
            sensor.state === "OFFLINE"
              ? "bg-[#f1f5f9] text-[#475569] ring-1 ring-inset ring-[#cbd5e1]"
              : sensor.state === "WARNING"
              ? "bg-[#f8f5e9] text-[#554d35] ring-1 ring-inset ring-[#ded5b5]"
              : sensor.state === "DANGER"
              ? "bg-[#fff1f2] text-[#b42318] ring-1 ring-inset ring-[#f3b4b9]"
              : sensor.state === "CAUTION"
              ? "bg-[#fff8e6] text-[#a16207] ring-1 ring-inset ring-[#f3d48a]"
              : "bg-[#eaf7ee] text-[#15803d]"
          }`}
        >
          {sensor.state}
        </span>
      </div>

      <div className="mt-auto flex items-center gap-1.5 border-t border-[#eef1ee] pt-3 text-xs text-[#718078]">
        <Clock size={13} className="shrink-0 text-[#718078]" />
        <span>Updated: {sensor.updated}</span>
      </div>
    </div>
  );
}


function DashboardOverview({ setPage, sensorData, hasPairedDevice = false, activeAlertCount = 0, liveAlerts = [], incidentReports = [], pairedDevices = [], selectedDeviceId = "", onSelectDevice }) {
  const alertLevel = activeAlertCount > 0 ? "WARNING" : "NORMAL";
  const onlineSensorCount = sensorData.filter((sensor) => sensor.state !== "OFFLINE").length;
  const recentAlertRows = liveAlerts.slice(0, 3).map((alert) => [
    alert.title,
    alert.description,
    alert.time,
    alert.id === "ALT-TILT" || alert.id === "ALT-VIBRATION" ? "DANGER" : alert.status === "Resolved" ? "NORMAL" : "WARNING",
    alert.id === "ALT-TILT" || alert.id === "ALT-VIBRATION" ? "red" : "green",
  ]);
  const recentIncidentRows = incidentReports.slice(0, 3).map((report) => [
    report.title,
    report.location,
    report.timestamp > 0
      ? new Date(report.timestamp).toLocaleString([], { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })
      : "Time unavailable",
    String(report.status).toUpperCase(),
    report.status === "Resolved" ? "green" : "amber",
  ]);

  return (
    <div className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-2 md:grid-cols-4">
        <MetricCard
          customIcon={
            alertLevel === "WARNING" ? (
              <img src={dashboardIcons.warning} alt="Warning status" className="h-12 w-12 shrink-0 object-contain" />
            ) : (
              <span className="grid h-12 w-12 shrink-0 place-items-center rounded-full bg-[#eaf7ee] text-[#087442]">
                <CheckCircle2 size={25} strokeWidth={2.2} aria-hidden="true" />
              </span>
            )
          }
          tone={alertLevel === "WARNING" ? "amber" : "green"}
          label="Current Alert Level"
          value={alertLevel}
          sub={alertLevel === "WARNING" ? "Conditions are becoming concerning. Please monitor closely." : "No active sensor warning detected."}
          action="View Details"
          onAction={() => setPage("alerts")}
        />
        <MetricCard
          customIcon={
            <span className="grid h-12 w-12 shrink-0 place-items-center rounded-full bg-[#f8f5e9]">
              <img src={dashboardIcons.alerts} alt="Active Alerts" className="dashboard-sensor-icon h-7 w-7 object-contain" />
            </span>
          }
          tone="amber"
          label="Active Alerts"
          value={String(activeAlertCount)}
          sub={activeAlertCount > 0 ? "Warning Level Alerts" : "No current alerts"}
          action="View Alerts"
          onAction={() => setPage("alerts")}
        />
        <MetricCard
          customIcon={
            <span className="grid h-12 w-12 shrink-0 place-items-center rounded-full bg-[#eaf7ee]">
              <img src={dashboardIcons.sensor} alt="Sensor Status" className="h-7 w-7 object-contain" />
            </span>
          }
          tone={onlineSensorCount === sensorData.length ? "green" : "neutral"}
          label="Sensor Status"
          value={hasPairedDevice ? `${onlineSensorCount} / ${sensorData.length}` : "Not paired"}
          sub={!hasPairedDevice ? "Pair an ESP32 device to view readings" : onlineSensorCount === sensorData.length ? "All sensors online" : `${sensorData.length - onlineSensorCount} sensor${sensorData.length - onlineSensorCount === 1 ? "" : "s"} offline`}
          action="View Sensors"
          onAction={() => setPage("sensors")}
        />
        <MetricCard
          customIcon={
            <span className="grid h-12 w-12 shrink-0 place-items-center rounded-full bg-[#eaf7ee]">
              <img src={dashboardIcons.reports} alt="Incident Reports" className="dashboard-sensor-icon h-7 w-7 object-contain" />
            </span>
          }
          tone="green"
          label="Incident Reports"
          value={String(incidentReports.length)}
          sub="Total submitted reports"
          action="View Reports"
          onAction={() => setPage("incidents")}
        />
      </div>

      <section>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
          <SectionPulseIcon className="w-6 h-6 shrink-0 text-[#0e7b42]" />
          <div>
            <h2 className="dashboard-section-title">
              Current Sensor Status
            </h2>
            <p className="mt-0.5 text-[0.7rem] text-[#718078]">
              Real-time readings from slope monitoring sensors
            </p>
          </div>
          </div>
        </div>
        {hasPairedDevice ? <div className="grid gap-4 sm:grid-cols-2 md:grid-cols-4">{sensorData.map((sensor) => <SensorCard key={sensor.name} sensor={sensor} />)}</div> : <div className="rounded-xl border border-dashed border-[#b9d8c5] bg-[#f6fbf7] p-6 text-center text-sm text-[#526057]">No sensor device is paired to this account yet. Pair an ESP32 device from Sensor Monitoring to view live readings.</div>}
      </section>

      <div className="grid gap-5 md:grid-cols-2">
        <ActivityList
          title="Recent Alerts"
          rows={recentAlertRows}
          action={() => setPage("alerts")}
        />
        <ActivityList
          title="Recent Incident Reports"
          rows={recentIncidentRows}
          action={() => setPage("incidents")}
        />
      </div>
      <div className="mt-8 pb-4 text-center text-xs text-[#718078]">
        © 2026 SlopeSense. All rights reserved.
      </div>
    </div>
  );
}

function ActivityList({ title, rows, action }) {
  const isIncidentList = title === "Recent Incident Reports";

  const rowIcon = (row, index) => {
    if (isIncidentList) {
      return (
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-[#eaf7ee]">
          <img src={dashboardIcons.reports} alt="Report" className="dashboard-sensor-icon h-5 w-5 object-contain" />
        </span>
      );
    }
    if (index === 0) {
      return (
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-[#eaf7ee]">
          <img src={dashboardIcons.warning} alt="Warning" className="dashboard-sensor-icon h-5 w-5 object-contain" />
        </span>
      );
    }
    if (index === 1) {
      return (
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-[#eaf7ee]">
          <img src={dashboardIcons.rain} alt="Rain" className="dashboard-sensor-icon h-5 w-5 object-contain" />
        </span>
      );
    }
    return (
      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-[#eaf7ee]">
        <img src={dashboardIcons.stable} alt="Tilt" className="dashboard-sensor-icon h-5 w-5 object-contain" />
      </span>
    );
  };

  return (
    <section className="dashboard-card p-5">
      <div className="flex items-center justify-between border-b border-[#edf0ed] pb-3">
        <h2 className="dashboard-section-title">
          {title}
        </h2>
        <button onClick={action} className="text-xs font-bold text-[#087442] hover:underline">
          View All <ChevronRight className="inline" size={14} />
        </button>
      </div>
      <div className="divide-y divide-[#edf0ed]">
        {rows.length === 0 ? (
          <div className="flex min-h-[92px] items-center justify-center px-4 py-6 text-center text-xs text-[#64748b]">
            No Firebase records available.
          </div>
        ) : rows.map((row, index) => (
          <div key={row[0]} className="flex min-h-[68px] items-center gap-3 py-3">
            {rowIcon(row, index)}
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-bold text-[#27352f]">{row[0]}</div>
              <div className="mt-0.5 truncate text-xs text-[#64748b]">{row[1]}</div>
            </div>
            <div className="shrink-0 text-right">
              <span
                className={`status-badge ${
                  row[3] === "DANGER"
                    ? "bg-[#fee2e2] text-[#b91c1c] ring-1 ring-inset ring-[#fecaca]"
                    : row[3] === "WARNING" || row[3] === "PENDING"
                    ? "bg-[#f8f5e9] text-[#554d35] ring-1 ring-inset ring-[#ded5b5]"
                    : "bg-[#eaf7ee] text-[#276749] ring-1 ring-inset ring-[#cde8d6]"
                }`}
              >
                {row[3]}
              </span>
              <div className="mt-1 text-[0.68rem] text-[#7e8983]">{row[2]}</div>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

function LegacyReferenceChart({ type }) {
  const config = {
    soil: {
      title: "SOIL MOISTURE (%)",
      legend: "Soil Moisture (%)",
      color: "#15803d",
      latest: "Latest: 72%",
      ticks: ["100%", "75%", "50%", "25%", "0%"],
      points: "10,95 26,90 44,95 62,86 80,82 98,70 116,80 134,60 152,65 170,48 188,56 206,42 224,50 240,30",
      area: "M10 95 L26 90 L44 95 L62 86 L80 82 L98 70 L116 80 L134 60 L152 65 L170 48 L188 56 L206 42 L224 50 L240 30 L240 118 L10 118 Z",
      showDots: true,
    },
    rain: {
      title: "RAIN SENSOR - ADC READING",
      legend: "Rain ADC",
      color: "#2f6f4e",
      latest: "Latest: 2,740",
      ticks: ["4000", "3000", "2000", "1000", "0"],
      points: "10,50 30,40 50,56 70,44 90,60 110,48 130,34 150,56 170,42 190,60 210,70 230,54 240,34",
      area: "M10 50 L30 40 L50 56 L70 44 L90 60 L110 48 L130 34 L150 56 L170 42 L190 60 L210 70 L230 54 L240 34 L240 118 L10 118 Z",
      showDots: true,
    },
    tilt: {
      title: "TILT SENSOR - DETECTION",
      legend: "Tilt Detected (1=Detected, 0=Stable)",
      color: "#2f6f4e",
      latest: "Latest: 0 (Stable)",
      ticks: ["1 (Detected)", "0 (Stable)"],
      event: true,
    },
    vibration: {
      title: "VIBRATION SENSOR - DETECTION",
      legend: "Vibration Detected (1=Detected, 0=Stable)",
      color: "#2f6f4e",
      latest: "Latest: 0 (No Vibration)",
      ticks: ["1 (Detected)", "0 (Stable)"],
      vibration: true,
    },
  }[type];

  const labels = ["10:00 AM", "4:00 PM", "10:00 PM", "4:00 AM"];

  return (
    <div className="flex flex-col min-w-0 rounded-xl border border-[#dfe7e1] bg-white p-4 shadow-[0_2px_8px_rgba(20,61,42,0.03)]">
      <div className="text-xs font-extrabold uppercase tracking-tight text-center truncate" style={{ color: config.color }}>
        {config.title}
      </div>
      <div className="mt-1.5 flex items-center justify-center gap-1.5 text-xs text-[#64748b]">
        <span className="h-2 w-2 rounded-full shrink-0" style={{ backgroundColor: config.color }} />
        <span className="truncate font-semibold">{config.legend}</span>
      </div>

      <div className="mt-3 flex gap-2">
        <div className="flex h-[130px] w-[54px] shrink-0 flex-col justify-between pb-4 pt-1 text-right text-[11px] font-semibold text-[#475569]">
          {config.ticks.map((tick) => (
            <span key={tick} className="truncate">{tick}</span>
          ))}
        </div>

        <div className="min-w-0 flex-1">
          <svg viewBox="0 0 250 130" className="h-[130px] w-full overflow-visible" preserveAspectRatio="none">
            <defs>
              <linearGradient id={`grad-${type}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={config.color} stopOpacity="0.25" />
                <stop offset="100%" stopColor={config.color} stopOpacity="0.02" />
              </linearGradient>
            </defs>
            <g stroke="#f1f5f9" strokeWidth="1">
              <line x1="10" y1="10" x2="240" y2="10" />
              <line x1="10" y1="37" x2="240" y2="37" />
              <line x1="10" y1="64" x2="240" y2="64" />
              <line x1="10" y1="91" x2="240" y2="91" />
              <line x1="10" y1="118" x2="240" y2="118" stroke="#cbd5e1" />
            </g>

            {config.area && <path d={config.area} fill={`url(#grad-${type})`} />}
            {config.points && (
              <polyline
                points={config.points}
                fill="none"
                stroke={config.color}
                strokeWidth="2.2"
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            )}
            {config.showDots &&
              config.points
                .split(" ")
                .map((pt, i) => {
                  const [cx, cy] = pt.split(",");
                  return <circle key={i} cx={cx} cy={cy} r="3" fill={config.color} />;
                })}

            {config.event && (
              <>
                <rect x="120" y="24" width="34" height="94" fill="#2f6f4e" fillOpacity="0.12" />
                <rect x="120" y="24" width="34" height="94" fill="none" stroke={config.color} strokeWidth="1.5" />
                <line x1="10" y1="118" x2="120" y2="118" stroke={config.color} strokeWidth="1.5" />
                <line x1="154" y1="118" x2="240" y2="118" stroke={config.color} strokeWidth="1.5" />
              </>
            )}

            {config.vibration && (
              <>
                <line x1="10" y1="118" x2="240" y2="118" stroke={config.color} strokeWidth="1" />
                {[45, 100, 190, 200].map((x) => (
                  <path
                    key={x}
                    d={`M${x} 118 L${x} 60 L${x + 6} 60 L${x + 6} 118`}
                    fill="none"
                    stroke={config.color}
                    strokeWidth="1.5"
                  />
                ))}
              </>
            )}
          </svg>

          <div className="mt-2 flex justify-between text-[11px] font-semibold text-[#475569]">
            {labels.map((lbl) => (
              <span key={lbl}>{lbl}</span>
            ))}
          </div>
        </div>
      </div>

      <div className="mt-3 text-center text-xs font-extrabold" style={{ color: config.color }}>
        {config.latest}
      </div>
    </div>
  );
}

function MonitoringThresholdGuide({ soilWarning = 70, rainTrigger = 601, sensitivity = "medium" }) {
  const soilDanger = Math.min(100, soilWarning + 10);
  const rainAdvisory = Math.max(0, rainTrigger - 300);
  const rainHeavy = Math.min(1023, rainTrigger + 200);
  const movementThreshold = sensitivity === "high" ? "2° change" : sensitivity === "low" ? "10° change" : "5° change";
  const groups = [
    {
      title: "Soil Moisture",
      icon: Droplet,
      ranges: ["Below 40% · Normal", "40–59% · Caution", "60–79% · Warning", "80% or higher · Danger"],
    },
    {
      title: "Rainfall (0–1023 ADC)",
      icon: CloudRain,
      ranges: ["0–300 · Dry", "301–600 · Light", "601–800 · Moderate", "801–1023 · Heavy"],
    },
    {
      title: "Tilt and Vibration",
      icon: Activity,
      ranges: ["Stable · No movement detected", "Detected · Warning indicator"],
    },
  ];

  return (
    <section className="dashboard-card h-full p-5 sm:p-6">
      <h2 className="dashboard-section-title">Monitoring Threshold Guide</h2>
      <div className="mt-4 space-y-4">
        {groups.map(({ title, icon: Icon, ranges }) => (
          <div key={title} className="rounded-lg border border-[#e5ebe7] bg-[#fafcfb] p-3.5">
            <div className="flex items-center gap-2 text-sm font-bold text-[#27352f]">
              <Icon size={16} className="text-[#2f6f4e]" />
              {title}
            </div>
            <ul className="mt-2 space-y-1.5 text-xs leading-5 text-[#64748b]">
              {(title === "Soil Moisture" ? [`Below ${Math.max(0, soilWarning - 30)}% - Normal`, `${Math.max(0, soilWarning - 30)}-${Math.max(0, soilWarning - 1)}% - Caution`, `${soilWarning}-${Math.max(soilWarning, soilDanger - 1)}% - Warning`, `${soilDanger}% or higher - Danger`] : title.startsWith("Rainfall") ? [`0-${Math.max(0, rainAdvisory - 1)} - Dry / Normal`, `${rainAdvisory}-${Math.max(rainAdvisory, rainTrigger - 1)} - Light / Caution`, `${rainTrigger}-${Math.max(rainTrigger, rainHeavy - 1)} - Moderate / Warning`, `${rainHeavy}-1023 - Heavy / Danger`] : ["Stable - No movement detected", `Detected - Warning indicator (${movementThreshold})`]).map((range) => (
                <li key={range} className="flex gap-2">
                  <span className={`mt-2 h-1.5 w-1.5 shrink-0 rounded-full ${range.includes("Danger") ? "bg-[#b91c1c]" : "bg-[#5f806d]"}`} />
                  <span>{range}</span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}

const historyTypeAliases = {
  soil: ["soil", "soilSensor", "soilMoisture"],
  rain: ["rain", "rainSensor", "slope-01"],
  tilt: ["tilt", "tiltSensor"],
  vibration: ["vibration", "vibrationSensor"],
};

const getHistoryTimestamp = (record = {}) => {
  const value = Number(record.timestamp ?? record.createdAt ?? record.recordedAt ?? record.time ?? 0);
  return value > 0 && value < 1e12 ? value * 1000 : value;
};

const getReportTimestamp = (item = {}) => {
  const raw = item.timestamp ?? item.createdAt ?? item.reportedAt ?? item.submittedAt;
  if (typeof raw === "string" && Number.isNaN(Number(raw))) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  const numeric = Number(raw ?? 0);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return numeric < 1e12 ? numeric * 1000 : numeric;
};

const getHistoryValue = (type, record = {}) => {
  if (type === "soil") return Number(record.moisturePercent ?? record.value ?? 0);
  if (type === "rain") return Number(record.rawValue ?? record.value ?? 0);
  if (type === "tilt") return getDetectionState(record, ["tiltDetected", "detected", "value", "level", "status"]) ? 1 : 0;
  return getDetectionState(record, ["vibrationDetected", "detected", "value", "level", "status"]) ? 1 : 0;
};

const normalizeSensorHistory = (value = {}) => Object.fromEntries(
  Object.entries(historyTypeAliases).map(([type, aliases]) => {
    const source = aliases.map((alias) => value?.[alias]).find(Boolean) ?? {};
    const recordsSource = source.history ?? source.readings ?? source;
    const records = (Array.isArray(recordsSource) ? recordsSource : Object.values(recordsSource ?? {}))
      .filter((record) => record && typeof record === "object" && getHistoryTimestamp(record) > 0)
      .sort((a, b) => getHistoryTimestamp(a) - getHistoryTimestamp(b));
    return [type, records];
  })
);

function ReferenceChart({ type, records = [] }) {
  const config = {
    soil: { title: "Soil Moisture Trend", label: "Moisture (%)", max: 100, ticks: ["100%", "50%", "0%"] },
    rain: { title: "Rainfall History", label: "Rainfall (ADC)", max: 1023, ticks: ["1023", "512", "0"] },
    tilt: { title: "Slope Movement Events", label: "Stable / detected", max: 1, ticks: ["Detected", "Stable"] },
    vibration: { title: "Ground Vibration Events", label: "Stable / detected", max: 1, ticks: ["Detected", "Stable"] },
  }[type];
  const values = records.map((record) => ({ timestamp: getHistoryTimestamp(record), value: getHistoryValue(type, record) })).filter((record) => record.timestamp > 0);
  const start = values[0]?.timestamp ?? 0;
  const end = values.at(-1)?.timestamp ?? start;
  const span = Math.max(end - start, 1);
  const points = values.map((record) => {
    const x = 10 + ((record.timestamp - start) / span) * 230;
    const y = 112 - (Math.min(Math.max(record.value, 0), config.max) / config.max) * 96;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(" ");

  return (
    <div className="dashboard-card flex min-h-[250px] min-w-0 flex-col p-4">
      <div className="text-center text-sm font-bold text-[#27352f]">{config.title}</div>
      <div className="mt-1 flex items-center justify-center gap-1.5 text-xs text-[#64748b]">
        <span className="h-2 w-2 rounded-full bg-[#2f6f4e]" />
        <span>{config.label}</span>
      </div>
      {values.length === 0 ? (
        <div className="mt-4 flex flex-1 items-center justify-center rounded-lg border border-dashed border-[#d7e1da] bg-[#f8fbf9] px-4 text-center text-xs leading-5 text-[#64748b]">
          No timestamped Firebase history for this period.
        </div>
      ) : (
        <div className="mt-4 flex flex-1 gap-3">
          <div className="flex h-[150px] w-14 shrink-0 flex-col justify-between py-1 text-right text-[10px] font-medium text-[#64748b]">
            {config.ticks.map((tick) => <span key={tick}>{tick}</span>)}
          </div>
          <div className="min-w-0 flex-1">
            <svg viewBox="0 0 250 120" className="h-[150px] w-full" preserveAspectRatio="none" aria-label={`${config.title} chart`}>
              <g stroke="#e8eeea" strokeWidth="1">
                <line x1="10" y1="16" x2="240" y2="16" />
                <line x1="10" y1="64" x2="240" y2="64" />
                <line x1="10" y1="112" x2="240" y2="112" />
              </g>
              <polyline points={points} fill="none" stroke="#2f6f4e" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />
              {values.map((record, index) => {
                const [cx, cy] = points.split(" ")[index].split(",");
                return <circle key={`${record.timestamp}-${index}`} cx={cx} cy={cy} r="3" fill="#2f6f4e" />;
              })}
            </svg>
            <div className="mt-1 flex justify-between text-[10px] text-[#718078]">
              <span>
                {span > 24 * 60 * 60 * 1000
                  ? new Date(start).toLocaleDateString([], { month: "short", day: "numeric" })
                  : new Date(start).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
              </span>
              <span>
                {span > 24 * 60 * 60 * 1000
                  ? new Date(end).toLocaleDateString([], { month: "short", day: "numeric" })
                  : new Date(end).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function LiveReadingCard({ sensor }) {
  const offline = !sensor || sensor.state === "OFFLINE";

  return (
    <div className="dashboard-card flex min-h-[170px] flex-col p-4">
      <div className="dashboard-eyebrow">{sensor?.name || "Sensor"}</div>
      <div className="mt-1 text-xs text-[#64748b]">{sensor?.code || "Live Firebase reading"}</div>
      <div className={`mt-5 text-2xl font-extrabold tracking-tight ${offline ? "text-[#64748b]" : "text-[#27352f]"}`}>
        {sensor?.value ?? "—"}
      </div>
      <div className="mt-1 text-xs leading-5 text-[#64748b]">
        {sensor?.detail || "No Firebase reading available."}
      </div>
      <div className="mt-auto flex items-center justify-between border-t border-[#eef1ee] pt-3 text-xs text-[#718078]">
        <span>{offline ? "Offline" : "Live snapshot"}</span>
        <span>{sensor?.updated || "Unavailable"}</span>
      </div>
    </div>
  );
}

const soilClassification = (value, thresholds = defaultSensorThresholds) => value >= thresholds.soilEvacuation ? "Danger" : value >= thresholds.soilWarning ? "Warning" : value >= thresholds.soilAdvisory ? "Caution" : "Normal";
const rainClassification = (value, thresholds = defaultSensorThresholds) => value >= thresholds.rainEvacuation ? "Heavy" : value >= thresholds.rainTrigger ? "Moderate" : value >= thresholds.rainAdvisory ? "Light" : "Dry";

const buildEnvironmentalEvents = (history = {}, thresholds = defaultSensorThresholds) => {
  const events = [];
  const addTransitions = (type, classify, label, reading) => {
    let previous = null;
    (history[type] ?? []).forEach((record) => {
      const current = classify(getHistoryValue(type, record), thresholds);
      const changed = previous !== null && current !== previous;
      const status = ["Danger", "Heavy"].includes(current) ? "DANGER" : ["Warning", "Moderate"].includes(current) ? "WARNING" : ["Caution", "Light"].includes(current) ? "CAUTION" : "NORMAL";
      events.push({
        timestamp: getHistoryTimestamp(record),
        event: changed ? `${label} changed from ${previous} to ${current}` : `${label} reading recorded`,
        reading: reading(getHistoryValue(type, record), current),
        status,
      });
      previous = current;
    });
  };

  addTransitions("soil", soilClassification, "Soil moisture", (value, status) => `${value}% · ${status}`);
  addTransitions("rain", rainClassification, "Rainfall", (value, status) => `${value} ADC · ${status}`);

  ["tilt", "vibration"].forEach((type) => {
    let previouslyDetected = false;
    (history[type] ?? []).forEach((record) => {
      const detected = getHistoryValue(type, record) === 1;
      if (detected && !previouslyDetected) {
        events.push({
          timestamp: getHistoryTimestamp(record),
          event: type === "tilt" ? "Slope movement detected" : "Ground vibration detected",
          reading: "Detected",
          status: "WARNING",
        });
      }
      previouslyDetected = detected;
    });
  });

  return events.filter((event) => event.timestamp > 0).sort((a, b) => b.timestamp - a.timestamp);
};

function DeviceManagement({ monitoringSensorData = [], onSelectDevice, currentUser }) {
  const [devices, setDevices] = useState({});
  const devicesRef = useRef({});
  const announcementSeenRef = useRef({});
  const [pairing, setPairing] = useState(false);
  const [wifiSsid, setWifiSsid] = useState("");
  const [wifiPassword, setWifiPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [pairMode, setPairMode] = useState("manual");
  const [scanError, setScanError] = useState("");
  const [selectedDevice, setSelectedDevice] = useState(null);
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const scanFrameRef = useRef(null);
  const visibleDevices = Object.values(devices).filter((device) =>
    device?.pairingStatus !== "paired" ||
    (currentUser?.uid && device.pairedByUid === currentUser.uid) ||
    (currentUser?.email && device.pairedByEmail === currentUser.email)
  );
  const load = useCallback(() => {
    if (!firebaseDatabase) return undefined;
    return onValue(dbRef(firebaseDatabase, "monitoringDevices"), (snapshot) => {
      const nextDevices = snapshot.val() ?? {};
      devicesRef.current = nextDevices;
      setDevices(nextDevices);
    }, () => toast.error("Unable to read monitoring devices from Firebase."));
  }, []);
  useEffect(() => load(), [load]);
  useEffect(() => {
    if (!firebaseDatabase) return undefined;
    return onValue(dbRef(firebaseDatabase, "deviceAnnouncements"), async (snapshot) => {
      const announcements = snapshot.val() ?? {};
      for (const [deviceId, announcement] of Object.entries(announcements)) {
        announcementSeenRef.current[deviceId] = Number(announcement.lastSeenAt ?? 0);
        const existing = devicesRef.current[deviceId];
        if (existing) {
          await update(dbRef(firebaseDatabase, `monitoringDevices/${deviceId}`), { connectionStatus: "online", lastCommunicationAt: announcement.lastSeenAt, wifiSsid: announcement.wifiSsid || existing.wifiSsid || null, productSsid: announcement.productSsid || existing.productSsid || null, productPasswordHash: announcement.productPasswordHash || existing.productPasswordHash || null, sensorTypes: announcement.sensorTypes || existing.sensorTypes });
          devicesRef.current[deviceId] = { ...existing, connectionStatus: "online", lastCommunicationAt: announcement.lastSeenAt, wifiSsid: announcement.wifiSsid || existing.wifiSsid || null, productSsid: announcement.productSsid || existing.productSsid || null, productPasswordHash: announcement.productPasswordHash || existing.productPasswordHash || null };
        } else {
          await set(dbRef(firebaseDatabase, `monitoringDevices/${deviceId}`), { deviceId, name: "ESP32 Monitoring Device", pairingStatus: "unpaired", connectionStatus: "online", wifiSsid: announcement.wifiSsid || null, productSsid: announcement.productSsid || null, productPasswordHash: announcement.productPasswordHash || null, createdAt: Date.now(), lastCommunicationAt: announcement.lastSeenAt, sensorTypes: announcement.sensorTypes || ["rain", "soilMoisture", "tilt", "vibration"] });
          devicesRef.current[deviceId] = { deviceId, pairingStatus: "unpaired", wifiSsid: announcement.wifiSsid || null, productSsid: announcement.productSsid || null, productPasswordHash: announcement.productPasswordHash || null };
        }
      }
    });
  }, []);
  const stopCamera = () => { streamRef.current?.getTracks().forEach((track) => track.stop()); streamRef.current = null; };
  useEffect(() => () => { stopCamera(); if (scanFrameRef.current) cancelAnimationFrame(scanFrameRef.current); }, []);
  const hashPassword = async (password) => { const bytes = new TextEncoder().encode(password); const digest = await crypto.subtle.digest("SHA-256", bytes); return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join(""); };
  const pair = async (event) => { event.preventDefault(); setBusy(true); try { const normalizedSsid = wifiSsid.trim(); if (!normalizedSsid || !wifiPassword) throw new Error("Enter the fixed Wi-Fi SSID and password printed with the ESP32."); const passwordHash = await hashPassword(wifiPassword); const device = Object.values(devicesRef.current).find((item) => item?.pairingStatus !== "paired" && item.productSsid === normalizedSsid && item.productPasswordHash === passwordHash); if (!device?.deviceId) throw new Error("No ESP32 matches those credentials. Check the printed SSID and password."); const normalizedId = device.deviceId; const qrPayload = JSON.stringify({ type: "slopesense-device", deviceId: normalizedId, name: device.name || "ESP32 Monitoring Device", connection: `Connected through ${normalizedSsid}`, sensorTypes: device.sensorTypes || ["rain", "soilMoisture", "tilt", "vibration"] }); await update(dbRef(firebaseDatabase, `monitoringDevices/${normalizedId}`), { pairingStatus: "paired", assignedLocation: null, wifiSsid: normalizedSsid, pairingQrPayload: qrPayload, qrRemovedAt: null, pairedAt: Date.now(), pairedByUid: firebaseAuth?.currentUser?.uid || null, pairedByEmail: firebaseAuth?.currentUser?.email || null }); setPairing(false); setWifiSsid(""); setWifiPassword(""); toast.success("ESP32 paired and QR generated"); } catch (error) { toast.error(error.message); } finally { setBusy(false); } };
  const unpair = async (deviceId) => { if (!window.confirm("Unpair this device? Historical readings will be preserved.")) return; try { await update(dbRef(firebaseDatabase, `monitoringDevices/${deviceId}`), { pairingStatus: "unpaired", assignedLocation: null, unpairedAt: Date.now() }); } catch (error) { toast.error(error.message); } };
  const removeQr = async (device) => { if (!window.confirm(`Remove the pairing and QR for ${device.assignedLocation || device.deviceId}?`)) return; try { const clearedDevice = { ...device, pairingStatus: "unpaired", assignedLocation: null, wifiSsid: null, wifiPassword: null, pairingQrPayload: null, qrRemovedAt: Date.now(), pairedByUid: null, pairedByEmail: null, unpairedAt: Date.now() }; devicesRef.current[device.deviceId] = clearedDevice; setDevices((current) => ({ ...current, [device.deviceId]: clearedDevice })); await update(dbRef(firebaseDatabase, `monitoringDevices/${device.deviceId}`), { pairingStatus: "unpaired", assignedLocation: null, wifiSsid: null, wifiPassword: null, pairingQrPayload: null, qrRemovedAt: Date.now(), pairedByUid: null, pairedByEmail: null, unpairedAt: Date.now() }); toast.success("Pairing and QR removed; device is ready for a fresh pair"); } catch (error) { toast.error(error.message || "Unable to remove the pairing."); } };
  const qrUrl = (device) => `https://quickchart.io/qr?size=800&margin=2&text=${encodeURIComponent(device.pairingQrPayload || JSON.stringify({ type: "slopesense-device", deviceId: device.deviceId, name: device.name || "ESP32 Monitoring Device", sensorTypes: device.sensorTypes || [] }))}`;
  const downloadQr = async (device) => { try { const response = await fetch(qrUrl(device)); if (!response.ok) throw new Error("Unable to download the QR code."); const blob = await response.blob(); const link = document.createElement("a"); link.href = URL.createObjectURL(blob); link.download = `${device.deviceId}-pairing-qr.png`; document.body.appendChild(link); link.click(); link.remove(); window.setTimeout(() => URL.revokeObjectURL(link.href), 1000); } catch (error) { toast.error(error.message || "Unable to download the QR code."); } };
  const printQr = (device) => { const printWindow = window.open("", "_blank", "noopener,noreferrer,width=700,height=800"); if (!printWindow) return toast.error("Allow pop-ups to preview the QR code."); const imageUrl = qrUrl(device); printWindow.document.write(`<html><head><title>${device.deviceId} Pairing QR</title><style>body{font-family:Arial,sans-serif;text-align:center;padding:32px;color:#27352f}main{max-width:560px;margin:0 auto}img{display:block;width:420px;max-width:90vw;margin:24px auto}h1{font-size:22px}p{font-family:monospace;color:#52635a}.actions{display:flex;justify-content:center;gap:12px;margin-top:24px}button{border:0;border-radius:8px;background:#087442;color:#fff;cursor:pointer;font-weight:700;padding:12px 20px}button.secondary{background:#e8f2eb;color:#087442}@media print{.actions{display:none}body{padding:0}}</style></head><body><main><h1>SlopeSense ESP32 Pairing</h1><p>${device.deviceId}</p><img src="${imageUrl}" alt="Pairing QR code for ${device.deviceId}" /><div class="actions"><button onclick="window.print()">Print QR</button><button class="secondary" onclick="window.close()">Close Preview</button></div></main></body></html>`); printWindow.document.close(); };
  return <section className="dashboard-card p-5 sm:p-6">
    <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#edf0ed] pb-4"><div><h2 className="dashboard-section-title">ESP32 Monitoring Devices</h2><p className="mt-1 text-xs text-[#64748b]">One device groups the four environmental sensors and one deployment location.</p></div><div className="flex gap-2"><button type="button" onClick={() => setPairing(true)} className="rounded-lg border border-[#087442] px-3 py-2 text-xs font-bold text-[#087442]">Pair New Device</button></div></div>
    {visibleDevices.filter((device) => device.pairingQrPayload).length > 0 && <div className="mt-5 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">{visibleDevices.filter((device) => device.pairingQrPayload).map((device) => <div key={`qr-${device.deviceId}`} className="rounded-xl border border-[#b9d8c5] bg-[#f6fbf7] p-4"><div className="text-xs font-bold text-[#087442]">{device.assignedLocation || "Assigned deployment"}</div><div className="mt-1 font-mono text-sm font-extrabold text-[#27352f]">{device.deviceId}</div><button type="button" onClick={() => { setSelectedDevice(device); onSelectDevice?.(device); }} className="mt-3 block w-full rounded-lg bg-white p-3 transition hover:ring-2 hover:ring-[#087442]/30"><img className="mx-auto aspect-square w-full max-w-[240px]" alt={`Device information QR code for ${device.assignedLocation || device.deviceId}`} src={qrUrl(device)} /><span className="mt-2 block text-[10px] font-bold text-[#087442]">View deployment readings</span></button><p className="mt-2 text-center text-[10px] text-[#64748b]">Device information QR · SSID: {device.wifiSsid || "configured"}</p><div className="mt-3 grid grid-cols-2 gap-2"><button type="button" onClick={() => downloadQr(device)} className="rounded-lg border border-[#b9d8c5] bg-white px-3 py-2 text-xs font-bold text-[#087442]">Download QR</button><button type="button" onClick={() => printQr(device)} className="rounded-lg bg-[#087442] px-3 py-2 text-xs font-bold text-white">Print QR</button></div><button type="button" onClick={() => removeQr(device)} className="mt-2 w-full rounded-lg border border-[#f1c4bd] bg-white px-3 py-2 text-xs font-bold text-[#b42318] transition hover:bg-[#fff4f2]">Remove Pairing & QR</button>{device.pairingStatus === "paired" && <button type="button" onClick={() => unpair(device.deviceId)} className="mt-3 w-full text-center text-xs font-bold text-[#b42318] underline underline-offset-2">Unpair device</button>}</div>)}</div>}
    {pairing && <><button type="button" onClick={() => setPairing(false)} className="fixed inset-0 z-40 bg-slate-950/40 backdrop-blur-[2px]" /><div className="fixed inset-x-3 top-1/2 z-50 max-h-[92vh] -translate-y-1/2 overflow-y-auto rounded-2xl bg-white p-5 shadow-2xl sm:left-1/2 sm:w-full sm:max-w-lg sm:-translate-x-1/2 sm:p-6"><div className="flex items-start justify-between"><div><h3 className="text-lg font-extrabold text-[#111827]">Pair New Device</h3><p className="mt-1 text-xs text-[#64748b]">Enter the fixed Wi-Fi details printed with the ESP32 package.</p></div><button type="button" onClick={() => setPairing(false)} className="rounded-lg p-1 hover:bg-slate-100"><X size={18} /></button></div><form onSubmit={pair} className="mt-5 rounded-xl border border-[#dfe7e1] p-4"><div className="grid gap-3"><input required value={wifiSsid} onChange={(e) => setWifiSsid(e.target.value)} placeholder="Fixed Wi-Fi SSID" className="w-full rounded-lg border border-[#dfe7e1] px-3 py-3 text-xs outline-none focus:border-[#087442]" /><input required type="password" value={wifiPassword} onChange={(e) => setWifiPassword(e.target.value)} placeholder="Fixed Wi-Fi password" className="w-full rounded-lg border border-[#dfe7e1] px-3 py-3 text-xs outline-none focus:border-[#087442]" /></div><button disabled={busy} className="mt-4 w-full rounded-lg bg-[#087442] px-4 py-3 text-xs font-bold text-white disabled:opacity-50">{busy ? "Pairing..." : "Pair Device"}</button></form></div></>}
  </section>;
}

function SensorRegistration({ monitoringSensorData = [] }) {
  const [assignments, setAssignments] = useState({});
  const [selectedId, setSelectedId] = useState(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sensorFilter, setSensorFilter] = useState("All sensors");
  const [form, setForm] = useState({ label: "", area: "", landmark: "" });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!firebaseDatabase) return undefined;
    return onValue(dbRef(firebaseDatabase, "sensorAssignments"), (snapshot) => {
      setAssignments(snapshot.val() ?? {});
    });
  }, []);

  useEffect(() => {
    if (!selectedId) return;
    const current = assignments[selectedId] ?? {};
    setForm({ label: current.label || "", area: current.area || "", landmark: current.landmark || "" });
  }, [assignments, selectedId]);

  const openRegistration = (sensorId) => {
    setSelectedId(sensorId || monitoringSensorData[0]?.id || "soil");
    setDrawerOpen(true);
  };

  const filteredSensors = monitoringSensorData.filter((sensor) =>
    sensorFilter === "All sensors" || sensor.name.toLowerCase().includes(sensorFilter.toLowerCase())
  );

  const saveAssignment = async (event) => {
    event.preventDefault();
    if (!firebaseDatabase || !form.area.trim()) return;
    setSaving(true);
    try {
      const sensorIndex = Math.max(0, monitoringSensorData.findIndex((sensor) => sensor.id === selectedId));
      await set(dbRef(firebaseDatabase, `sensorAssignments/${selectedId}`), {
        firmwareId: `S-${String(sensorIndex + 1).padStart(3, "0")}`,
        label: form.label.trim() || monitoringSensorData.find((sensor) => sensor.id === selectedId)?.name || selectedId,
        area: form.area.trim(),
        landmark: form.landmark.trim(),
        updatedAt: new Date().toISOString(),
      });
      toast.success("Sensor assignment saved", { description: "The deployment location is now linked to this sensor." });
      setDrawerOpen(false);
    } catch (error) {
      toast.error("Unable to save sensor assignment", { description: error?.message || "Check Firebase permissions." });
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="dashboard-card p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#edf0ed] pb-4">
        <div>
          <h2 className="dashboard-section-title">Sensor Deployment Register</h2>
          <p className="mt-1 max-w-2xl text-xs leading-5 text-[#64748b]">Keep a simple field record of where each sensor is deployed. This works without GPS.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select value={sensorFilter} onChange={(e) => setSensorFilter(e.target.value)} className="rounded-lg border border-[#dfe7e1] bg-white px-3 py-2.5 text-xs font-bold text-[#475569] outline-none focus:border-[#087442]">
            {['All sensors', 'Soil', 'Rain', 'Tilt', 'Vibration'].map((filter) => <option key={filter}>{filter}</option>)}
          </select>
          <button type="button" onClick={() => openRegistration()} className="inline-flex items-center gap-2 rounded-lg bg-[#087442] px-3.5 py-2.5 text-xs font-bold text-white shadow-sm transition hover:bg-[#065e35]"><Check size={15} /> Register sensor</button>
        </div>
      </div>

      <div className="mt-5 overflow-x-auto">
        <table className="w-full min-w-[620px] text-left text-xs">
          <thead><tr className="border-b border-[#e5ebe6] text-[0.68rem] font-bold uppercase tracking-[0.06em] text-[#64748b]"><th className="pb-3 pr-4">Firmware ID</th><th className="pb-3 pr-4">Sensor</th><th className="pb-3 pr-4">Assigned location</th><th className="pb-3 pr-4">Status</th><th className="pb-3 text-right">Action</th></tr></thead>
          <tbody className="divide-y divide-[#f1f5f9]">
          {filteredSensors.map((sensor) => {
            const assigned = assignments[sensor.id];
            const firmwareId = `S-${String(monitoringSensorData.indexOf(sensor) + 1).padStart(3, "0")}`;
            return <tr key={sensor.id} className="text-[#475569]">
              <td className="py-3.5 pr-4 font-mono text-[0.7rem] font-bold text-[#27352f]">{assigned?.firmwareId || firmwareId}</td>
              <td className="py-3.5 pr-4 font-bold text-[#27352f]">{assigned?.label || sensor.name}</td>
              <td className="py-3.5 pr-4">{assigned?.area ? <><span className="font-semibold text-[#27352f]">{assigned.area}</span>{assigned.landmark && <span className="block text-[0.68rem] text-[#94a3b8]">{assigned.landmark}</span>}</> : <span className="text-[#94a3b8]">Not registered</span>}</td>
              <td className="py-3.5 pr-4"><span className={`rounded-full px-2 py-0.5 text-[0.62rem] font-bold ${assigned?.area ? "bg-[#eaf7ee] text-[#15803d]" : "bg-[#f1f5f9] text-[#64748b]"}`}>{assigned?.area ? "REGISTERED" : "UNREGISTERED"}</span></td>
              <td className="py-3.5 text-right"><button type="button" onClick={() => openRegistration(sensor.id)} className="font-bold text-[#087442] hover:underline">{assigned?.area ? "Edit" : "Register"}</button></td>
            </tr>;
          })}
          {filteredSensors.length === 0 && <tr><td colSpan={5} className="py-8 text-center text-xs text-[#64748b]">No sensors match this filter.</td></tr>}
          </tbody>
        </table>
      </div>

      {drawerOpen && <>
        <button type="button" aria-label="Close sensor registration" onClick={() => setDrawerOpen(false)} className="fixed inset-0 z-40 bg-slate-950/30" />
        <aside className="fixed right-0 top-0 z-50 flex h-full w-full max-w-md flex-col border-l border-[#dfe7e1] bg-white p-6 shadow-2xl" aria-label="Sensor registration drawer">
          <div className="flex items-start justify-between border-b border-[#edf0ed] pb-4"><div><div className="text-[0.68rem] font-bold uppercase tracking-[0.08em] text-[#087442]">Sensor registration</div><h3 className="mt-1 text-lg font-extrabold text-[#111827]">Assign deployment location</h3></div><button type="button" onClick={() => setDrawerOpen(false)} className="rounded-lg p-2 text-[#64748b] hover:bg-slate-100" aria-label="Close"><X size={19} /></button></div>
          <form onSubmit={saveAssignment} className="mt-6 flex flex-1 flex-col">
            <div className="rounded-xl bg-[#f1faf4] p-4"><div className="text-[0.68rem] font-bold uppercase tracking-[0.08em] text-[#53635a]">Selected firmware ID</div><div className="mt-1 font-mono text-lg font-extrabold text-[#087442]">{`S-${String(Math.max(0, monitoringSensorData.findIndex((sensor) => sensor.id === selectedId)) + 1).padStart(3, "0")}`}</div><div className="mt-1 text-xs text-[#64748b]">{monitoringSensorData.find((sensor) => sensor.id === selectedId)?.name || "Sensor"}</div></div>
            <label className="mt-5 text-xs font-bold text-[#475569]">Display label<input value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} placeholder="e.g. Upper Slope Soil" className="mt-1.5 w-full rounded-lg border border-[#dfe7e1] px-3 py-2.5 text-xs outline-none focus:border-[#087442]" /></label>
            <label className="mt-4 text-xs font-bold text-[#475569]">Assigned area <span className="text-[#b42318]">*</span><input required value={form.area} onChange={(e) => setForm({ ...form, area: e.target.value })} placeholder="e.g. Sitio Mabini, Zone 2" className="mt-1.5 w-full rounded-lg border border-[#dfe7e1] px-3 py-2.5 text-xs outline-none focus:border-[#087442]" /></label>
            <label className="mt-4 text-xs font-bold text-[#475569]">Landmark or field notes <span className="font-medium text-[#94a3b8]">(optional)</span><textarea rows={4} value={form.landmark} onChange={(e) => setForm({ ...form, landmark: e.target.value })} placeholder="e.g. beside the concrete footbridge" className="mt-1.5 w-full resize-none rounded-lg border border-[#dfe7e1] px-3 py-2.5 text-xs outline-none focus:border-[#087442]" /></label>
            <div className="mt-auto pt-6"><button type="submit" disabled={saving || !firebaseDatabase} className="w-full rounded-lg bg-[#087442] px-4 py-3 text-xs font-bold text-white hover:bg-[#065e35] disabled:cursor-not-allowed disabled:opacity-50">{saving ? "Saving..." : "Save registration"}</button>{!firebaseDatabase && <p className="mt-2 text-[0.68rem] text-[#b42318]">Firebase is not configured, so registrations cannot be saved.</p>}</div>
          </form>
        </aside>
      </>}
    </section>
  );
}

function SensorsPage({ monitoringSensorData = [], sensorHistory = {}, currentUser, hasPairedDevice = false, selectedDeviceId = "", onSelectDeviceId }) {
  const [selectedDevice, setSelectedDevice] = useState(null);
  const [sensorConfig, setSensorConfig] = useState({ soilAdvisory: 60, soilWarning: 75, soilEvacuation: 90, rainAdvisory: 301, rainTrigger: 601, rainEvacuation: 801, tiltAdvisory: 2, tiltWarning: 5, tiltEvacuation: 10, vibrationAdvisory: 300, vibrationWarning: 600, vibrationEvacuation: 800, sensitivity: "medium" });
  useEffect(() => {
    if (!firebaseDatabase) return undefined;
    const configPath = selectedDeviceId ? `sensorConfig/${selectedDeviceId}` : "sensorConfig";
    return onValue(dbRef(firebaseDatabase, configPath), (snapshot) => {
      const value = snapshot.val() ?? {};
      setSensorConfig({ soilAdvisory: Number(value.soil?.advisory ?? 60), soilWarning: Number(value.soil?.warning ?? 75), soilEvacuation: Number(value.soil?.evacuation ?? 90), rainAdvisory: Number(value.rain?.advisory ?? 301), rainTrigger: Number(value.rain?.warning ?? value.rain?.trigger ?? 601), rainEvacuation: Number(value.rain?.evacuation ?? 801), tiltAdvisory: Number(value.tilt?.advisory ?? 2), tiltWarning: Number(value.tilt?.warning ?? 5), tiltEvacuation: Number(value.tilt?.evacuation ?? 10), vibrationAdvisory: Number(value.vibration?.advisory ?? 300), vibrationWarning: Number(value.vibration?.warning ?? 600), vibrationEvacuation: Number(value.vibration?.evacuation ?? 800), sensitivity: value.sensitivity ?? "medium" });
    });
  }, [selectedDeviceId]);
  const [activeTimeRange, setActiveTimeRange] = useState("7D");
  const [environmentHistoryPage, setEnvironmentHistoryPage] = useState(1);
  const environmentHistoryPageSize = 8;
  const dayMs = 24 * 60 * 60 * 1000;
  const rangeMilliseconds = { "1D": 1 * dayMs, "7D": 7 * dayMs, "14D": 14 * dayMs, "30D": 30 * dayMs, ALL: null };
  const selectedRangeMs = rangeMilliseconds[activeTimeRange];
  const cutoff = selectedRangeMs ? Date.now() - selectedRangeMs : 0;
  const filteredHistory = Object.fromEntries(
    Object.keys(historyTypeAliases).map((type) => [type, (sensorHistory[type] ?? []).filter((record) => getHistoryTimestamp(record) >= cutoff)])
  );
  const historyForDisplay = filteredHistory;
  const storedEnvironmentalEvents = buildEnvironmentalEvents(sensorHistory, sensorConfig);
  const environmentalEvents = !hasPairedDevice ? [] : storedEnvironmentalEvents;
  const environmentHistoryPageCount = Math.max(1, Math.ceil(environmentalEvents.length / environmentHistoryPageSize));
  const visibleEnvironmentalEvents = environmentalEvents.slice(
    (environmentHistoryPage - 1) * environmentHistoryPageSize,
    environmentHistoryPage * environmentHistoryPageSize,
  );
  useEffect(() => {
    setEnvironmentHistoryPage((page) => Math.min(page, environmentHistoryPageCount));
  }, [environmentHistoryPageCount]);

  return (
    <div className="space-y-6">
      <DeviceManagement currentUser={currentUser} monitoringSensorData={monitoringSensorData} onSelectDevice={(device) => { setSelectedDevice(device); onSelectDeviceId?.(device?.deviceId || ""); window.setTimeout(() => document.getElementById("grouped-device-readings")?.scrollIntoView({ behavior: "smooth", block: "start" }), 0); }} />
      {!hasPairedDevice && <div className="rounded-xl border border-dashed border-[#b9d8c5] bg-[#f6fbf7] p-6 text-center text-sm text-[#526057]">No sensor device is paired to this account yet. Pair an ESP32 device above using its QR code to enable sensor readings.</div>}
      <div className="grid gap-4 sm:grid-cols-2 md:grid-cols-4">
        {selectedDevice && hasPairedDevice && <div id="grouped-device-readings" className="dashboard-card col-span-full flex flex-wrap items-center justify-between gap-3 border-[#b9d8c5] bg-[#f6fbf7] p-4"><div><div className="text-[0.68rem] font-bold uppercase tracking-[0.08em] text-[#087442]">Selected ESP32 sensor group</div><div className="mt-1 font-mono text-sm font-extrabold text-[#27352f]">{selectedDevice.deviceId}</div><div className="mt-1 text-xs text-[#64748b]">The four readings and history below belong to this device.</div></div><button type="button" onClick={() => setSelectedDevice(null)} className="rounded-lg p-2 text-[#64748b] hover:bg-white" aria-label="Clear selected device"><X size={18} /></button></div>}
        {monitoringSensorData.map((sensor) => (
          <MonitoringSensorCard key={sensor.name} sensor={sensor} />
        ))}
      </div>

      {hasPairedDevice && <section className="dashboard-card p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#edf0ed] pb-4">
          <div>
            <h2 className="dashboard-section-title">
              Sensor Reading History
            </h2>
            <p className="mt-1 text-xs text-[#64748b]">{selectedDevice ? `Readings for ${selectedDevice.deviceId} and its four grouped sensors.` : "Timestamped sensor readings for the selected period."}</p>
          </div>

          <div className="flex items-center gap-1.5 rounded-lg border border-[#dfe7e1] bg-white p-1">
            {["1D", "7D", "14D", "30D", "ALL"].map((range) => (
              <button key={range} onClick={() => setActiveTimeRange(range)} className={`rounded-md px-3 py-1.5 text-xs font-bold transition ${activeTimeRange === range ? "bg-[#006b37] text-white shadow-sm" : "text-[#64748b] hover:bg-[#f3f7f4]"}`}>
                {range === "ALL" ? "All" : range}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 pt-6 sm:grid-cols-2 lg:grid-cols-4">
          {["soil", "rain", "tilt", "vibration"].map((type) => (
            <ReferenceChart key={type} type={type} records={historyForDisplay[type]} />
          ))}
        </div>

        <div className="mt-6 flex items-start gap-2 rounded-lg border border-[#dfe7e1] bg-[#f6faf7] px-4 py-3 text-xs leading-5 text-[#526057]">
          <Info size={16} className="shrink-0 text-[#087442]" />
          <span>
            Charts show sensor readings for the selected period.
          </span>
        </div>
      </section>}

      <div className="grid items-stretch gap-6 lg:grid-cols-[1.6fr_1fr]">
        <section className="environment-history dashboard-card h-full p-4 sm:p-6">
          <h2 className="dashboard-section-title">
            Environmental Event History
          </h2>
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-[#e5e9e6] pb-3 text-[0.68rem] font-bold uppercase tracking-[0.06em] text-[#64748b]">
                  <th className="pb-3 pr-4 font-extrabold">Time</th>
                  <th className="pb-3 pr-4 font-extrabold">Event</th>
                  <th className="pb-3 pr-4 font-extrabold">Reading / Condition</th>
                  <th className="pb-3 text-right font-extrabold">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#f1f5f9]">
                {environmentalEvents.length === 0 ? (
                  <tr><td colSpan={4} className="py-10 text-center text-xs text-[#64748b]">No meaningful environmental events are stored in Firebase yet.</td></tr>
                ) : visibleEnvironmentalEvents.map((row) => (
                  <tr key={`${row.timestamp}-${row.event}`} className={`text-xs text-[#475569] hover:bg-[#f8fbf9] ${row.isFallback ? "bg-[#fffdf5]" : ""}`}>
                    <td data-label="Time" className="py-3.5 pr-4 whitespace-nowrap">{new Date(row.timestamp).toLocaleString([], { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })}</td>
                    <td data-label="Event" className="py-3.5 pr-4 font-bold text-[#1e293b]">{row.event}</td>
                    <td data-label="Reading / Condition" className="py-3.5 pr-4 whitespace-nowrap">{row.reading}</td>
                    <td data-label="Status" className="py-3.5 text-right whitespace-nowrap">
                      <span
                        className={`inline-block rounded px-2.5 py-0.5 text-[0.65rem] font-extrabold tracking-wider ${
                          row.status === "DANGER"
                            ? "bg-[#fee2e2] text-[#b91c1c] ring-1 ring-inset ring-[#fecaca]"
                            : row.status === "WARNING"
                            ? "bg-[#f8f5e9] text-[#554d35] ring-1 ring-inset ring-[#ded5b5]"
                            : row.status === "CAUTION"
                            ? "bg-[#fff8e6] text-[#a16207] ring-1 ring-inset ring-[#f3d48a]"
                            : "bg-[#eaf7ee] text-[#15803d]"
                        }`}
                      >
                        {row.status}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {environmentalEvents.length > environmentHistoryPageSize && (
            <div className="mt-4 flex items-center justify-between border-t border-[#eef1ee] pt-4 text-xs text-[#64748b]">
              <span>Page {environmentHistoryPage} of {environmentHistoryPageCount}</span>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setEnvironmentHistoryPage((page) => Math.max(1, page - 1))}
                  disabled={environmentHistoryPage === 1}
                  className="rounded-lg border border-[#dfe7e1] bg-white px-3 py-1.5 font-bold text-[#27352f] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Previous
                </button>
                <button
                  type="button"
                  onClick={() => setEnvironmentHistoryPage((page) => Math.min(environmentHistoryPageCount, page + 1))}
                  disabled={environmentHistoryPage === environmentHistoryPageCount}
                  className="rounded-lg border border-[#dfe7e1] bg-white px-3 py-1.5 font-bold text-[#27352f] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </section>

        <div className="threshold-guide min-w-0 h-full">
          <MonitoringThresholdGuide {...sensorConfig} />
        </div>
      </div>

    </div>
  );
}

function MiniChart({ title, color, values, value }) {
  return <div><div className="flex items-start justify-between gap-2"><div><div className="text-[0.63rem] font-extrabold uppercase text-[#53635a]">{title}</div><div className="mt-1 text-[0.58rem] text-[#9aa39e]">Last 24 hours</div></div><div className="text-[0.72rem] font-extrabold" style={{ color }}>{value}</div></div><div className="mt-4 flex h-[100px] items-end gap-1 border-b border-l border-[#e5ebe6] px-2 pb-0 pt-3">{values.map((height, index) => <div key={index} className="flex-1 rounded-t-sm opacity-85" style={{ height: `${height}%`, backgroundColor: color }} />)}</div><div className="mt-2 flex justify-between text-[0.52rem] text-[#a3aca7]"><span>10:00 AM</span><span>4:00 PM</span><span>4:00 AM</span></div></div>;
}

function buildLiveAlertsFromSensors(liveSensors = {}, location = "Monitoring location unavailable") {
  if (!Object.values(liveSensors).some((sensor) => sensor && Object.keys(sensor).length > 0)) {
    return [];
  }

  const soil = liveSensors.soil ?? {};
  const rain = liveSensors.rain ?? {};
  const tilt = liveSensors.tilt ?? {};
  const vibration = liveSensors.vibration ?? {};
  const hasSoilReading = hasNumericReading(soil.moisturePercent);
  const soilMoisture = hasSoilReading ? Number(soil.moisturePercent) : 0;
  const rainRaw = Number(rain.rawValue ?? 0);
  const rainLevel = String(rain.level ?? "DRY").toUpperCase();
  const soilTriggered = hasSoilReading && soilMoisture >= 70;
  const rainTriggered = rainRaw > 0 || rainLevel !== "DRY";
  const tiltTriggered = getDetectionState(tilt, ["tiltDetected", "detected", "value", "level", "status"]);
  const vibrationTriggered = getDetectionState(vibration, ["vibrationDetected", "detected", "value", "level", "status"]);

  const alerts = [];

  if (soilTriggered) {
    alerts.push({
      id: "ALT-SOIL",
      title: "High Soil Moisture Detected",
      description: `Soil moisture reached ${soilMoisture}% and exceeds the critical threshold.`,
      device: "soilSensor",
      sensorType: "Soil Moisture Sensor",
      location,
      subLocation: "Slope monitoring area",
      severity: "CRITICAL",
      status: "New",
      date: new Date().toLocaleDateString(),
      time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
      reading: `${soilMoisture}%`,
      threshold: "70%",
    });
  }

  if (rainTriggered) {
    alerts.push({
      id: "ALT-RAIN",
      title: "Rain Detected",
      description: `Rain sensor ${rainLevel === "DRY" ? "reported activity" : "is detecting rainfall"} at ${rainRaw} ADC.`,
      device: "slope-01",
      sensorType: "Rain Sensor",
      location,
      subLocation: "Slope monitoring area",
      severity: "CRITICAL",
      status: "New",
      date: new Date().toLocaleDateString(),
      time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
      reading: `${rainRaw} ADC`,
      threshold: "0 ADC or dry state",
    });
  }

  if (tiltTriggered) {
    alerts.push({
      id: "ALT-TILT",
      title: "Tilt Detected",
      description: "The tilt sensor detected a change in slope position.",
      device: "tiltSensor",
      sensorType: "Tilt Sensor",
      location,
      subLocation: "Slope monitoring area",
      severity: "CRITICAL",
      status: "New",
      date: new Date().toLocaleDateString(),
      time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
      reading: "Detected",
      threshold: "No movement",
    });
  }

  if (vibrationTriggered) {
    alerts.push({
      id: "ALT-VIBRATION",
      title: "Vibration Detected",
      description: "The vibration sensor detected ground movement.",
      device: "vibrationSensor",
      sensorType: "Vibration Sensor",
      location,
      subLocation: "Slope monitoring area",
      severity: "CRITICAL",
      status: "New",
      date: new Date().toLocaleDateString(),
      time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
      reading: "Detected",
      threshold: "No movement",
    });
  }

  if (alerts.length === 0) {
    return [{
      id: "ALT-NORMAL",
      title: "No Active Alerts",
      description: "Current Firebase sensor readings are normal. No moisture or rainfall alert is active.",
      device: "System",
      sensorType: "Auto Monitor",
      location,
      subLocation: "Slope monitoring area",
      severity: "INFO",
      status: "Resolved",
      date: new Date().toLocaleDateString(),
      time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
      reading: "Normal",
      threshold: "N/A",
    }];
  }

  return alerts;
}

const sensitivityPresets = {
  low: { soilAdvisory: 55, soilWarning: 85, soilEvacuation: 95, rainAdvisory: 501, rainTrigger: 801, rainWarning: 801, rainEvacuation: 1023, tiltAdvisory: 5, tiltWarning: 10, tiltEvacuation: 15, vibrationAdvisory: 600, vibrationWarning: 800, vibrationEvacuation: 1000 },
  medium: { soilAdvisory: 45, soilWarning: 75, soilEvacuation: 85, rainAdvisory: 301, rainTrigger: 601, rainWarning: 601, rainEvacuation: 801, tiltAdvisory: 2, tiltWarning: 5, tiltEvacuation: 10, vibrationAdvisory: 300, vibrationWarning: 600, vibrationEvacuation: 800 },
  high: { soilAdvisory: 30, soilWarning: 60, soilEvacuation: 70, rainAdvisory: 101, rainTrigger: 301, rainWarning: 301, rainEvacuation: 601, tiltAdvisory: 1, tiltWarning: 2, tiltEvacuation: 5, vibrationAdvisory: 100, vibrationWarning: 300, vibrationEvacuation: 600 },
};

function SensorSettingsModal({ open, onClose, pairedDevices = [], selectedDeviceId = "" }) {
  const defaults = { soilAdvisory: 60, soilWarning: 75, soilEvacuation: 90, rainAdvisory: 301, rainTrigger: 601, rainWarning: 601, rainEvacuation: 801, tiltAdvisory: 2, tiltWarning: 5, tiltEvacuation: 10, vibrationAdvisory: 300, vibrationWarning: 600, vibrationEvacuation: 800, sensitivity: "medium", soilSampleCount: 8, soilStabilitySeconds: 3, rainSampleCount: 4, rainStabilitySeconds: 2, tiltStabilitySeconds: 2, vibrationStabilitySeconds: 1, multiSensorCount: 2 };
  const [settings, setSettings] = useState(defaults);
  const [settingsDeviceId, setSettingsDeviceId] = useState(selectedDeviceId || pairedDevices[0]?.deviceId || "");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open || !firebaseDatabase) return undefined;
    const configPath = settingsDeviceId ? `sensorConfig/${settingsDeviceId}` : "sensorConfig";
    return onValue(dbRef(firebaseDatabase, configPath), (snapshot) => {
      const value = snapshot.val() ?? {};
      setSettings({
        soilAdvisory: Number(value.soil?.advisory ?? defaults.soilAdvisory),
        soilWarning: Number(value.soil?.warning ?? defaults.soilWarning),
        soilEvacuation: Number(value.soil?.evacuation ?? defaults.soilEvacuation),
        rainAdvisory: Number(value.rain?.advisory ?? defaults.rainAdvisory),
        rainTrigger: Number(value.rain?.trigger ?? value.rain?.warning ?? defaults.rainTrigger),
        rainWarning: Number(value.rain?.warning ?? defaults.rainWarning),
        rainEvacuation: Number(value.rain?.evacuation ?? defaults.rainEvacuation),
        tiltAdvisory: Number(value.tilt?.advisory ?? defaults.tiltAdvisory),
        tiltWarning: Number(value.tilt?.warning ?? defaults.tiltWarning),
        tiltEvacuation: Number(value.tilt?.evacuation ?? defaults.tiltEvacuation),
        vibrationAdvisory: Number(value.vibration?.advisory ?? defaults.vibrationAdvisory),
        vibrationWarning: Number(value.vibration?.warning ?? defaults.vibrationWarning),
        vibrationEvacuation: Number(value.vibration?.evacuation ?? defaults.vibrationEvacuation),
        sensitivity: value.sensitivity ?? defaults.sensitivity,
        soilSampleCount: Number(value.response?.soilSampleCount ?? defaults.soilSampleCount),
        soilStabilitySeconds: Number(value.response?.soilStabilitySeconds ?? defaults.soilStabilitySeconds),
        rainSampleCount: Number(value.response?.rainSampleCount ?? defaults.rainSampleCount), rainStabilitySeconds: Number(value.response?.rainStabilitySeconds ?? defaults.rainStabilitySeconds), tiltStabilitySeconds: Number(value.response?.tiltStabilitySeconds ?? defaults.tiltStabilitySeconds), vibrationStabilitySeconds: Number(value.response?.vibrationStabilitySeconds ?? defaults.vibrationStabilitySeconds),
        multiSensorCount: Number(value.multiSensorCount ?? defaults.multiSensorCount),
      });
    });
  }, [open, settingsDeviceId]);

  const saveSettings = async () => {
    const numericValues = ["soilAdvisory", "soilWarning", "soilEvacuation", "rainAdvisory", "rainTrigger", "rainWarning", "rainEvacuation", "tiltAdvisory", "tiltWarning", "tiltEvacuation", "vibrationAdvisory", "vibrationWarning", "vibrationEvacuation", "soilSampleCount", "soilStabilitySeconds", "rainSampleCount", "rainStabilitySeconds", "tiltStabilitySeconds", "vibrationStabilitySeconds", "multiSensorCount"].map((key) => Number(settings[key]));
    if (numericValues.some((value) => !Number.isFinite(value))) {
      toast.error("Unable to save sensor settings", { description: "Enter a valid number for every threshold." });
      return;
    }
    const soilWarning = Math.max(0, Math.min(100, Number(settings.soilWarning)));
    const rainTrigger = Math.max(0, Math.min(1023, Number(settings.rainTrigger)));
    setSaving(true);
    try {
      await set(dbRef(firebaseDatabase, settingsDeviceId ? `sensorConfig/${settingsDeviceId}` : "sensorConfig"), {
        soil: { advisory: Number(settings.soilAdvisory), warning: soilWarning, evacuation: Number(settings.soilEvacuation) },
        rain: { advisory: Number(settings.rainAdvisory), trigger: rainTrigger, warning: Number(settings.rainWarning), evacuation: Number(settings.rainEvacuation) },
        tilt: { advisory: Number(settings.tiltAdvisory), warning: Number(settings.tiltWarning), evacuation: Number(settings.tiltEvacuation) },
        vibration: { advisory: Number(settings.vibrationAdvisory), warning: Number(settings.vibrationWarning), evacuation: Number(settings.vibrationEvacuation) },
        sensitivity: settings.sensitivity,
        response: { soilSampleCount: Math.max(1, Math.min(32, Number(settings.soilSampleCount))), soilStabilitySeconds: Math.max(0, Math.min(30, Number(settings.soilStabilitySeconds))), rainSampleCount: Math.max(1, Math.min(32, Number(settings.rainSampleCount))), rainStabilitySeconds: Math.max(0, Math.min(30, Number(settings.rainStabilitySeconds))), tiltStabilitySeconds: Math.max(0, Math.min(30, Number(settings.tiltStabilitySeconds))), vibrationStabilitySeconds: Math.max(0, Math.min(30, Number(settings.vibrationStabilitySeconds))) },
        multiSensorCount: Number(settings.multiSensorCount),
        updatedAt: Date.now(),
        updatedBy: firebaseAuth?.currentUser?.uid ?? "dashboard",
      });
      toast.success("Sensor settings saved successfully.");
      onClose();
    } catch (error) {
      toast.error("Unable to save sensor settings", { description: error?.message || "Check Firebase permissions." });
    } finally {
      setSaving(false);
    }
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm animate-in fade-in">
      <div className="max-h-[calc(100vh-2rem)] w-full max-w-md overflow-y-auto rounded-2xl border border-[#dfe7e1] bg-white p-4 shadow-2xl sm:p-6" role="dialog" aria-modal="true" aria-labelledby="sensor-settings-title">
        <div className="flex items-center justify-between border-b border-[#edf0ed] pb-3.5">
          <div className="flex items-center gap-2.5">
            <Settings size={20} className="text-[#006b37]" />
            <h3 id="sensor-settings-title" className="text-base font-bold text-[#111827]">Sensor Settings</h3>
          </div>
          <button onClick={onClose} className="grid h-8 w-8 place-items-center rounded-lg text-[#64748b] hover:bg-slate-100" aria-label="Close sensor settings">
            <X size={18} />
          </button>
        </div>

        <div className="mt-4 space-y-4 text-xs">
          <label className="block text-xs font-bold text-[#475569]">Choose deployment<select value={settingsDeviceId} onChange={(event) => setSettingsDeviceId(event.target.value)} className="mt-1.5 w-full rounded-lg border border-[#dfe7e1] bg-white px-3 py-2.5 text-xs font-semibold text-[#1f2937] outline-none focus:border-[#006b37]"><option value="">All devices (legacy)</option>{pairedDevices.map((device) => <option key={device.deviceId} value={device.deviceId}>{`${device.assignedLocation || "Unnamed deployment"} (${device.deviceId})`}</option>)}</select><span className="mt-1 block text-[10px] font-medium text-[#64748b]">These settings will apply only to the selected ESP32.</span></label>
          <label className="block rounded-xl border border-[#dfe7e1] bg-[#f8fbf9] p-4 text-xs font-bold text-[#475569]">How quickly should it react?<select value={settings.sensitivity} onChange={(event) => setSettings((current) => ({ ...current, sensitivity: event.target.value, ...sensitivityPresets[event.target.value] }))} className="mt-2 w-full rounded-lg border border-[#dfe7e1] bg-white px-3 py-2.5 text-xs font-semibold text-[#1f2937] outline-none focus:border-[#006b37]"><option value="low">Slow — ignores small changes</option><option value="medium">Normal — recommended</option><option value="high">Fast — notices small changes</option></select><span className="mt-2 block text-[10px] font-medium leading-4 text-[#64748b]">Choose Fast only when you want small changes to be noticed quickly.</span></label>
          <div className="space-y-3">
            {[['Soil Moisture','Measures how wet the soil is. The ESP32 averages readings, then waits before changing the dashboard value.','soilSampleCount','soilStabilitySeconds'],['Rainfall','Measures the rain sensor value. Averaging reduces short electrical spikes.','rainSampleCount','rainStabilitySeconds'],['Tilt','Measures slope movement. The warning must remain active before it is shown.','tiltStabilitySeconds',null],['Vibration','Measures ground vibration. A short event must last before it is shown.','vibrationStabilitySeconds',null]].map(([name, help, sampleKey, delayKey]) => <div key={name} className="rounded-xl border border-[#e5ebe7] bg-white p-3"><div className="text-xs font-extrabold text-[#27352f]">{name}</div><div className="mt-1 text-[10px] leading-4 text-[#64748b]">{help}</div><div className="mt-2 grid grid-cols-2 gap-2">{delayKey ? <label className="text-[10px] font-bold text-[#475569]">Readings to average<input type="number" min="1" max="32" value={settings[sampleKey]} onChange={(event) => setSettings((current) => ({ ...current, [sampleKey]: event.target.value }))} className="mt-1 w-full rounded-lg border border-[#dfe7e1] px-2 py-2 text-xs font-semibold outline-none focus:border-[#006b37]" /></label> : <span />}{<label className="text-[10px] font-bold text-[#475569]">Wait time (seconds)<input type="number" min="0" max="30" value={settings[delayKey || sampleKey]} onChange={(event) => setSettings((current) => ({ ...current, [delayKey || sampleKey]: event.target.value }))} className="mt-1 w-full rounded-lg border border-[#dfe7e1] px-2 py-2 text-xs font-semibold outline-none focus:border-[#006b37]" /></label>}</div><div className="mt-2 text-[10px] font-medium text-[#64748b]">Output: a steadier dashboard reading and a clearer status label.</div></div>)}
          </div>
          <div className="grid grid-cols-3 gap-2">
            {[['soilAdvisory','Soil advisory (%)'],['soilWarning','Soil warning (%)'],['soilEvacuation','Soil evacuation (%)'],['rainAdvisory','Rain advisory (ADC)'],['rainWarning','Rain warning (ADC)'],['rainEvacuation','Rain evacuation (ADC)'],['tiltAdvisory','Tilt advisory (°)'],['tiltWarning','Tilt warning (°)'],['tiltEvacuation','Tilt evacuation (°)'],['vibrationAdvisory','Vibration advisory (raw)'],['vibrationWarning','Vibration warning (raw)'],['vibrationEvacuation','Vibration evacuation (raw)']].map(([key, label]) => <label key={key} className="text-[10px] font-bold text-[#475569]">{label}<input aria-label={label} type="number" min="0" max={key.startsWith('soil') ? 100 : key.startsWith('tilt') ? 90 : 1023} value={settings[key]} onChange={(event) => setSettings((current) => ({ ...current, [key]: event.target.value }))} className="mt-1 w-full rounded-lg border border-[#dfe7e1] px-2 py-2 text-xs font-semibold text-[#1f2937] outline-none focus:border-[#006b37]" /></label>)}
          </div>
          <div className="flex justify-end gap-2 border-t border-[#edf0ed] pt-4">
            <button type="button" disabled={saving} onClick={() => setSettings(defaults)} className="mr-auto rounded-lg border border-[#dfe7e1] px-4 py-2 text-xs font-bold text-[#64748b] hover:bg-slate-50 disabled:opacity-60">Restore Defaults</button>
            <button onClick={onClose} className="rounded-lg border border-[#dfe7e1] px-4 py-2 text-xs font-bold text-[#64748b] hover:bg-slate-50">Cancel</button>
            <button disabled={saving} onClick={() => void saveSettings()} className="rounded-lg bg-[#006b37] px-4 py-2 text-xs font-bold text-white hover:bg-[#00522a] disabled:opacity-60">{saving ? "Saving..." : "Save Changes"}</button>
          </div>
        </div>
      </div>
    </div>
  );
}

const buildReadableLiveAlerts = (liveSensors = {}, location = "Monitoring location unavailable", sensorHistory = {}) => {
  const soil = liveSensors.soil ?? {};
  const rain = liveSensors.rain ?? {};
  const tilt = liveSensors.tilt ?? {};
  const vibration = liveSensors.vibration ?? {};
  const soilMoisture = Number(soil.moisturePercent ?? 0);
  const rainValue = Number(rain.rawValue ?? 0);
  const tiltDetected = getDetectionState(tilt, ["tiltDetected", "detected", "value", "level", "status"]);
  const vibrationDetected = getDetectionState(vibration, ["vibrationDetected", "detected", "value", "level", "status"]);
  const movementDetected = tiltDetected || vibrationDetected;
  const detectedAt = Math.max(Number(soil.receivedAt ?? 0), Number(rain.receivedAt ?? 0), Number(tilt.receivedAt ?? 0), Number(vibration.receivedAt ?? 0));
  const alerts = [];

  const addHistoryAlerts = (type, title, description, condition, recommended, reading, threshold, danger = false) => {
    (sensorHistory[type] ?? []).forEach((record, index) => {
      const value = getHistoryValue(type, record);
      const exceedsThreshold = type === "soil" ? value >= 60 : type === "rain" ? value >= 601 : value === 1;
      if (!exceedsThreshold) return;
      const detectedAt = getHistoryTimestamp(record);
      alerts.push({ id: `history-${type}-${detectedAt}-${index}`, title, description: description(value), location, detectedAt, condition: condition(value), status: "resolved", recommended, reading: reading(value), threshold, danger, historical: true });
    });
  };

  addHistoryAlerts("soil", "Elevated Soil Moisture", (value) => `Historical sensor reading reached ${value}% and exceeded the normal range.`, (value) => value >= 80 ? "High soil moisture" : "Elevated soil moisture", "Review the reading alongside rainfall and movement history.", (value) => `${value}%`, "60%", true);
  addHistoryAlerts("rain", "Rainfall Exceeded Normal", (value) => `Historical rain sensor reading reached ${value} ADC and exceeded the normal range.`, (value) => value >= 801 ? "Heavy rainfall" : "Moderate rainfall", "Review rainfall alongside soil moisture and movement history.", (value) => `${value} ADC`, "601 ADC");
  addHistoryAlerts("tilt", "Possible Slope Movement", () => "The historical tilt sensor record detected a change in slope position.", () => "Movement detected", "Compare this event with rainfall and soil moisture readings.", () => "Detected", "No movement");
  addHistoryAlerts("vibration", "Ground Vibration Detected", () => "The historical vibration sensor record detected ground movement.", () => "Vibration detected", "Review the monitored area if vibration persists.", () => "Detected", "No movement");

  if (rainValue >= 801 && soilMoisture >= 80 && movementDetected) {
    alerts.push({
      id: "danger-combined",
      title: "Danger — Multiple Warning Signs",
      description: "Heavy rainfall, high soil moisture, and possible ground movement were detected. Immediate BDRRMC review is needed.",
      location,
      detectedAt,
      condition: "Danger",
      status: "attention",
      recommended: "Review the monitored area and coordinate the appropriate BDRRMC response.",
      danger: true,
    });
    return alerts;
  }

  if (rainValue >= 601) {
    const heavy = rainValue >= 801;
    alerts.push({
      id: "rainfall",
      title: heavy ? "Heavy Rainfall Detected" : "Moderate Rainfall Detected",
      description: heavy
        ? "Heavy rainfall is affecting the monitored area. Stay alert for further changes."
        : "Rainfall is increasing in the monitored area. Continue monitoring conditions.",
      location,
      detectedAt: Number(rain.receivedAt ?? detectedAt),
      condition: heavy ? "Heavy rainfall" : "Moderate rainfall",
      status: "attention",
      recommended: "Continue observing rainfall and related slope conditions.",
    });
  }

  if (soilMoisture >= 60) {
    const high = soilMoisture >= 80;
    alerts.push({
      id: "soil-moisture",
      title: high ? "High Soil Moisture Detected" : "Elevated Soil Moisture",
      description: high
        ? "The monitored soil has become highly saturated. Watch for additional warning signs."
        : "Soil moisture is increasing in the monitored area.",
      location,
      detectedAt: Number(soil.receivedAt ?? detectedAt),
      condition: high ? "High soil moisture" : "Elevated soil moisture",
      status: "attention",
      recommended: "Monitor rainfall and movement sensors for additional changes.",
    });
  }

  if (tiltDetected) {
    alerts.push({
      id: "slope-movement",
      title: "Possible Slope Movement",
      description: "A change in slope position was detected. Review the monitored area's condition.",
      location,
      detectedAt: Number(tilt.receivedAt ?? detectedAt),
      condition: "Movement detected",
      status: "attention",
      recommended: "Inspect the monitored condition and compare it with rainfall and soil moisture readings.",
    });
  }

  if (vibrationDetected) {
    alerts.push({
      id: "ground-vibration",
      title: "Ground Vibration Detected",
      description: "Unusual ground vibration was detected. Continue monitoring for further changes.",
      location,
      detectedAt: Number(vibration.receivedAt ?? detectedAt),
      condition: "Vibration detected",
      status: "attention",
      recommended: "Continue monitoring and review the area if vibration persists.",
    });
  }

  return alerts.sort((a, b) => b.detectedAt - a.detectedAt);
};

function SimplifiedAlertsPage({ liveSensors = {}, profile = {}, sensorHistory = {}, setPage, pairedDevices = [], selectedDeviceId = "", onSelectDeviceId }) {
  const [searchTerm, setSearchTerm] = useState("");
  const [filter, setFilter] = useState("all");
  const [selectedAlert, setSelectedAlert] = useState(null);
  const barangay = profile.barangay ? (/^barangay\b/i.test(profile.barangay) ? profile.barangay : `Barangay ${profile.barangay}`) : "Monitoring area";
  const location = [barangay, profile.city].filter(Boolean).join(", ");
  const selectedHistory = Object.fromEntries(Object.keys(historyTypeAliases).map((type) => [type, (sensorHistory[type] ?? []).filter((record) => record.deviceId === selectedDeviceId)]));
  const alerts = [...buildReadableLiveAlerts(liveSensors, location, selectedHistory)].sort((a, b) => b.detectedAt - a.detectedAt);
  const activeCount = alerts.filter((alert) => alert.status === "attention").length;
  const resolvedCount = alerts.filter((alert) => alert.status === "resolved").length;
  const visibleAlerts = alerts.filter((alert) => {
    const matchesFilter = filter === "all" || alert.status === filter;
    const query = searchTerm.trim().toLowerCase();
    return matchesFilter && (!query || [alert.title, alert.description, alert.location, alert.condition].some((value) => value.toLowerCase().includes(query)));
  });

  return (
    <div className="space-y-5">
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="dashboard-card p-5">
          <div className="flex items-center gap-2 text-xs font-bold text-[#554d35]"><AlertTriangle size={16} /> Needs Attention</div>
          <div className="mt-3 text-2xl font-extrabold text-[#27352f]">{activeCount}</div>
          <div className="mt-1 text-xs text-[#64748b]">Active warnings requiring review</div>
        </div>
        <div className="dashboard-card p-5">
          <div className="flex items-center gap-2 text-xs font-bold text-[#276749]"><CheckCircle2 size={16} /> Resolved</div>
          <div className="mt-3 text-2xl font-extrabold text-[#27352f]">{resolvedCount}</div>
          <div className="mt-1 text-xs text-[#64748b]">Verified resolved alerts</div>
        </div>
      </div>

      <section className="dashboard-card overflow-hidden">
        <div className="flex flex-col gap-3 border-b border-[#e7ece8] p-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-bold text-[#27352f]">Recent Alerts</h2>
            <p className="mt-0.5 text-xs text-[#64748b]">Newest conditions appear first.</p>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            {pairedDevices.length > 1 && <select aria-label="Alert device" value={selectedDeviceId} onChange={(event) => onSelectDeviceId?.(event.target.value)} className="rounded-lg border border-[#dfe7e1] bg-white px-3 py-2 text-xs font-semibold text-[#475569] outline-none focus:border-[#087442]">{pairedDevices.map((device) => <option key={device.deviceId} value={device.deviceId}>{`${device.assignedLocation || "Unnamed deployment"} (${device.deviceId})`}</option>)}</select>}
            <div className="flex items-center gap-2 rounded-lg border border-[#dfe7e1] bg-white px-3 py-2 text-[#64748b]">
              <Search size={15} />
              <input value={searchTerm} onChange={(event) => setSearchTerm(event.target.value)} placeholder="Search alerts" className="w-full bg-transparent text-xs text-[#27352f] outline-none sm:w-48" />
            </div>
            <select value={filter} onChange={(event) => setFilter(event.target.value)} className="rounded-lg border border-[#dfe7e1] bg-white px-3 py-2 text-xs font-semibold text-[#475569] outline-none focus:border-[#087442]">
              <option value="all">All</option>
              <option value="attention">Needs Attention</option>
              <option value="resolved">Resolved</option>
            </select>
          </div>
        </div>

        <div className="divide-y divide-[#edf0ed]">
          {visibleAlerts.length === 0 ? (
            <div className="px-5 py-12 text-center">
              <CheckCircle2 size={28} className="mx-auto text-[#2f6f4e]" />
              <div className="mt-3 text-sm font-bold text-[#27352f]">No alerts match this view</div>
              <p className="mt-1 text-xs text-[#64748b]">Current Firebase readings do not show a condition requiring attention.</p>
            </div>
          ) : visibleAlerts.slice(0, 10).map((alert) => (
            <article key={alert.id} className="p-4 sm:p-5">
              <div className="flex items-start gap-3">
                <span className={`mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-full ${alert.danger ? "bg-[#fee2e2] text-[#b91c1c]" : "bg-[#f8f5e9] text-[#6b5f38]"}`}>
                  <AlertTriangle size={17} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                    <h3 className="text-sm font-bold text-[#27352f]">{alert.title}</h3>
                    <time className="shrink-0 text-[11px] text-[#718078]" dateTime={new Date(alert.detectedAt).toISOString()}>{new Date(alert.detectedAt).toLocaleString("en-PH", { timeZone: "Asia/Manila", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</time>
                  </div>
                  <p className="mt-1 text-xs leading-5 text-[#64748b]">{alert.description}</p>
                  <div className="mt-3 flex flex-col gap-2 text-xs sm:flex-row sm:items-center sm:justify-between">
                    <span className="inline-flex items-center gap-1.5 text-[#526057]"><MapPin size={13} /> {alert.location}</span>
                    <button onClick={() => setSelectedAlert(alert)} className="inline-flex items-center gap-1 font-bold text-[#087442] hover:underline">View Details <ChevronRight size={13} /></button>
                  </div>
                </div>
              </div>
            </article>
          ))}
        </div>
      </section>

      {selectedAlert && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm">
          <div className="w-full max-w-lg rounded-2xl border border-[#dfe7e1] bg-white p-6 shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="alert-detail-title">
            <div className="flex items-start justify-between gap-4 border-b border-[#edf0ed] pb-4">
              <div><h3 id="alert-detail-title" className="text-lg font-bold text-[#27352f]">{selectedAlert.title}</h3><p className="mt-1 text-xs leading-5 text-[#64748b]">{selectedAlert.description}</p></div>
              <button onClick={() => setSelectedAlert(null)} className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-[#64748b] hover:bg-slate-100" aria-label="Close alert details"><X size={18} /></button>
            </div>
            <dl className="mt-4 grid gap-4 text-xs sm:grid-cols-2">
              <div><dt className="font-medium text-[#64748b]">Monitoring location</dt><dd className="mt-1 font-bold text-[#27352f]">{selectedAlert.location}</dd></div>
              <div><dt className="font-medium text-[#64748b]">Date and time detected</dt><dd className="mt-1 font-bold text-[#27352f]">{new Date(selectedAlert.detectedAt).toLocaleString("en-PH", { timeZone: "Asia/Manila", dateStyle: "medium", timeStyle: "short" })}</dd></div>
              <div><dt className="font-medium text-[#64748b]">Current condition</dt><dd className={`mt-1 font-bold ${selectedAlert.danger ? "text-[#b91c1c]" : "text-[#554d35]"}`}>{selectedAlert.condition}</dd></div>
              <div><dt className="font-medium text-[#64748b]">Recommended next step</dt><dd className="mt-1 font-bold leading-5 text-[#27352f]">{selectedAlert.recommended}</dd></div>
            </dl>
            <div className="mt-5 flex justify-end border-t border-[#edf0ed] pt-4"><button onClick={() => { setSelectedAlert(null); setPage("sensors"); }} className="rounded-lg bg-[#087442] px-4 py-2.5 text-xs font-bold text-white hover:bg-[#065e35]">Open Sensor Monitoring</button></div>
          </div>
        </div>
      )}
    </div>
  );
}

function AlertsPage({ markAllTrigger, liveSensors = {} }) {
  const [alerts, setAlerts] = useState(() => buildLiveAlertsFromSensors(liveSensors));

  const [searchTerm, setSearchTerm] = useState("");
  const [severityFilter, setSeverityFilter] = useState("All Severities");
  const [statusFilter, setStatusFilter] = useState("All Status");
  const [deviceFilter, setDeviceFilter] = useState("All Devices");
  const [selectedAlert, setSelectedAlert] = useState(null);
  const [currentPage, setCurrentPage] = useState(1);
  const lastTriggerRef = useRef(markAllTrigger);

  useEffect(() => {
    setAlerts(buildLiveAlertsFromSensors(liveSensors));
  }, [liveSensors]);

  useEffect(() => {
    if (markAllTrigger > 0 && markAllTrigger !== lastTriggerRef.current) {
      lastTriggerRef.current = markAllTrigger;
      setAlerts((prev) =>
        prev.map((a) => (a.status === "New" ? { ...a, status: "In Progress" } : a))
      );
      toast.success("All active alerts marked as read.");
    }
  }, [markAllTrigger]);

  const filteredAlerts = alerts.filter((alert) => {
    const matchesSearch =
      alert.title.toLowerCase().includes(searchTerm.toLowerCase()) ||
      alert.description.toLowerCase().includes(searchTerm.toLowerCase()) ||
      alert.device.toLowerCase().includes(searchTerm.toLowerCase()) ||
      alert.location.toLowerCase().includes(searchTerm.toLowerCase()) ||
      alert.subLocation.toLowerCase().includes(searchTerm.toLowerCase());

    const matchesSeverity =
      severityFilter === "All Severities" ||
      alert.severity.toUpperCase() === severityFilter.toUpperCase();

    const matchesStatus =
      statusFilter === "All Status" ||
      alert.status.toLowerCase() === statusFilter.toLowerCase();

    const matchesDevice =
      deviceFilter === "All Devices" ||
      alert.device === deviceFilter;

    return matchesSearch && matchesSeverity && matchesStatus && matchesDevice;
  });

  const handleStatusChange = (alertId, newStatus) => {
    setAlerts((prev) =>
      prev.map((a) => (a.id === alertId ? { ...a, status: newStatus } : a))
    );
    if (selectedAlert && selectedAlert.id === alertId) {
      setSelectedAlert((prev) => ({ ...prev, status: newStatus }));
    }
    toast.success(`Alert ${alertId} updated to ${newStatus}.`);
  };

  const statCards = [
    {
      id: "critical",
      icon: dashboardIcons.alertCritical,
      value: alerts.filter((alert) => alert.severity === "CRITICAL").length,
      label: "Critical Alerts",
      badge: "Requires immediate action",
      valueClass: "text-[#e11d48]",
      badgeClass: "bg-[#ffe4e8] text-[#e11d48]",
    },
    {
      id: "warning",
      icon: dashboardIcons.alertWarning,
      value: alerts.filter((alert) => alert.severity === "WARNING").length,
      label: "Warning Alerts",
      badge: "Needs attention",
      valueClass: "text-[#ea580c]",
      badgeClass: "bg-[#fff7ed] text-[#ea580c]",
    },
    {
      id: "info",
      icon: dashboardIcons.alertInfo,
      value: alerts.filter((alert) => alert.severity === "INFO").length,
      label: "Informational",
      badge: "For your information",
      valueClass: "text-[#2563eb]",
      badgeClass: "bg-[#eff6ff] text-[#2563eb]",
    },
    {
      id: "resolved",
      icon: dashboardIcons.alertResolved,
      value: alerts.filter((alert) => alert.status === "Resolved").length,
      label: "Resolved Today",
      badge: "Closed alerts",
      valueClass: "text-[#15803d]",
      badgeClass: "bg-[#f0fdf4] text-[#15803d]",
    },
  ];

  return (
    <div className="space-y-6">
      {/* 4 Summary Metric Cards */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {statCards.map((card) => (
          <div
            key={card.id}
            className="flex items-center gap-4 rounded-xl border border-[#dfe7e1] bg-white p-5 shadow-[0_4px_14px_rgba(20,61,42,0.03)]"
          >
            <img
              src={card.icon}
              alt={card.label}
              className="h-14 w-14 shrink-0 object-contain"
            />
            <div className="min-w-0">
              <div className={`text-3xl font-black leading-tight ${card.valueClass}`}>
                {card.value}
              </div>
              <div className="mt-0.5 text-xs sm:text-sm font-bold text-[#1f2937]">
                {card.label}
              </div>
              <span
                className={`inline-block mt-1 rounded-full px-2.5 py-0.5 text-[10px] font-bold ${card.badgeClass}`}
              >
                {card.badge}
              </span>
            </div>
          </div>
        ))}
      </div>

      {/* Filter and Search Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3 flex-1">
          <div className="relative min-w-[220px] max-w-xs flex-1">
            <Search
              size={15}
              className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#94a3b8]"
            />
            <input
              type="text"
              placeholder="Search alerts..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full rounded-lg border border-[#dfe7e1] bg-white py-2 pl-9 pr-4 text-xs text-[#1e293b] placeholder-[#94a3b8] outline-none transition focus:border-[#006b37]"
            />
          </div>

          <select
            value={severityFilter}
            onChange={(e) => setSeverityFilter(e.target.value)}
            className="rounded-lg border border-[#dfe7e1] bg-white px-3.5 py-2 text-xs font-semibold text-[#334155] outline-none transition hover:border-[#006b37] focus:border-[#006b37]"
          >
            <option>All Severities</option>
            <option value="CRITICAL">Critical</option>
            <option value="WARNING">Warning</option>
            <option value="INFO">Info</option>
          </select>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded-lg border border-[#dfe7e1] bg-white px-3.5 py-2 text-xs font-semibold text-[#334155] outline-none transition hover:border-[#006b37] focus:border-[#006b37]"
          >
            <option>All Status</option>
            <option value="New">New</option>
            <option value="In Progress">In Progress</option>
            <option value="Resolved">Resolved</option>
          </select>

          <select
            value={deviceFilter}
            onChange={(e) => setDeviceFilter(e.target.value)}
            className="rounded-lg border border-[#dfe7e1] bg-white px-3.5 py-2 text-xs font-semibold text-[#334155] outline-none transition hover:border-[#006b37] focus:border-[#006b37]"
          >
            <option>All Devices</option>
            <option value="Device 01">Device 01</option>
            <option value="Device 02">Device 02</option>
            <option value="Device 03">Device 03</option>
            <option value="Device 04">Device 04</option>
            <option value="Device 05">Device 05</option>
          </select>
        </div>

        <button
          onClick={() => toast.info("Date range: May 20, 2025 - May 27, 2025")}
          className="flex items-center gap-2 rounded-lg border border-[#dfe7e1] bg-white px-3.5 py-2 text-xs font-semibold text-[#334155] shadow-sm hover:bg-slate-50 transition"
        >
          <CalendarDays size={14} className="text-[#64748b]" />
          <span>May 20, 2025 - May 27, 2025</span>
          <ChevronDown size={14} className="text-[#64748b]" />
        </button>
      </div>

      {/* Alerts Table */}
      <div className="rounded-xl border border-[#dfe7e1] bg-white shadow-[0_4px_14px_rgba(20,61,42,0.03)] overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[#dfe7e1] bg-[#f8faf9] text-[0.72rem] font-bold text-[#475569]">
                <th className="py-3.5 pl-6 pr-4 font-bold">Alert</th>
                <th className="py-3.5 px-4 font-bold">Device</th>
                <th className="py-3.5 px-4 font-bold">Location</th>
                <th className="py-3.5 px-4 font-bold">Severity</th>
                <th className="py-3.5 px-4 font-bold">Status</th>
                <th className="py-3.5 px-4 font-bold">
                  <div className="flex items-center gap-1">
                    Time <ArrowDown size={13} className="text-[#006b37]" />
                  </div>
                </th>
                <th className="py-3.5 pl-4 pr-6 text-right font-bold">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#f1f5f9]">
              {filteredAlerts.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-12 text-center text-sm text-[#94a3b8]">
                    No alerts match the selected criteria.
                  </td>
                </tr>
              ) : (
                filteredAlerts.map((alert) => {
                  const isCritical = alert.severity === "CRITICAL";
                  const isWarning = alert.severity === "WARNING";
                  const isInfo = alert.severity === "INFO";

                  return (
                    <tr key={alert.id} className="hover:bg-[#fbfcfb] transition">
                      {/* Alert Title & Subtitle + Row Icon */}
                      <td className="py-4 pl-6 pr-4">
                        <div className="flex items-center gap-3.5">
                          <span
                            className={`grid h-10 w-10 shrink-0 place-items-center rounded-full ${
                              isCritical
                                ? "bg-[#fee2e2] text-[#e11d48]"
                                : isWarning
                                ? "bg-[#ffedd5] text-[#ea580c]"
                                : "bg-[#eff6ff] text-[#2563eb]"
                            }`}
                          >
                            {isCritical ? (
                              <AlertTriangle size={18} strokeWidth={2.3} />
                            ) : isWarning ? (
                              <span className="text-base font-black leading-none select-none">!</span>
                            ) : (
                              <Info size={18} strokeWidth={2.3} />
                            )}
                          </span>
                          <div className="min-w-0">
                            <div className="font-bold text-[#111827] text-sm">
                              {alert.title}
                            </div>
                            <div className="text-xs text-[#64748b]">
                              {alert.description}
                            </div>
                          </div>
                        </div>
                      </td>

                      {/* Device */}
                      <td className="py-4 px-4 whitespace-nowrap">
                        <div className="font-bold text-[#111827] text-xs sm:text-sm">
                          {alert.device}
                        </div>
                        <div className="text-xs text-[#64748b]">{alert.sensorType}</div>
                      </td>

                      {/* Location */}
                      <td className="py-4 px-4 whitespace-nowrap">
                        <div className="font-bold text-[#111827] text-xs sm:text-sm">
                          {alert.location}
                        </div>
                        <div className="text-xs text-[#64748b]">{alert.subLocation}</div>
                      </td>

                      {/* Severity Badge */}
                      <td className="py-4 px-4 whitespace-nowrap">
                        <span
                          className={`inline-block rounded-md px-2.5 py-1 text-[11px] font-extrabold tracking-wider ${
                            isCritical
                              ? "bg-[#ffe4e8] text-[#e11d48]"
                              : isWarning
                              ? "bg-[#fff7ed] text-[#ea580c]"
                              : "bg-[#eff6ff] text-[#2563eb]"
                          }`}
                        >
                          {alert.severity}
                        </span>
                      </td>

                      {/* Status */}
                      <td className="py-4 px-4 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center gap-1.5 text-xs font-bold ${
                            alert.status === "New"
                              ? "text-[#e11d48]"
                              : alert.status === "In Progress"
                              ? "text-[#ea580c]"
                              : "text-[#15803d]"
                          }`}
                        >
                          <span
                            className={`h-2 w-2 rounded-full ${
                              alert.status === "New"
                                ? "bg-[#e11d48]"
                                : alert.status === "In Progress"
                                ? "bg-[#ea580c]"
                                : "bg-[#15803d]"
                            }`}
                          />
                          {alert.status}
                        </span>
                      </td>

                      {/* Time */}
                      <td className="py-4 px-4 whitespace-nowrap">
                        <div className="font-bold text-[#111827] text-xs sm:text-sm">
                          {alert.date}
                        </div>
                        <div className="text-xs text-[#64748b]">{alert.time}</div>
                      </td>

                      {/* Actions */}
                      <td className="py-4 pl-4 pr-6 text-right whitespace-nowrap">
                        <button
                          onClick={() => setSelectedAlert(alert)}
                          className="inline-grid h-8 w-8 place-items-center rounded-lg border border-[#dfe7e1] text-[#64748b] hover:bg-[#f1f5f9] hover:text-[#0f172a] shadow-sm transition"
                          title="View Alert Details"
                        >
                          <Eye size={15} />
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#dfe7e1] px-6 py-4">
          <div className="text-xs font-medium text-[#64748b]">
            Showing 1 to {filteredAlerts.length} of 50 alerts
          </div>

          <div className="flex items-center gap-1.5 text-xs font-bold">
            <button
              disabled={currentPage === 1}
              onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
              className="grid h-8 w-8 place-items-center rounded-lg border border-[#dfe7e1] text-[#64748b] hover:bg-[#f8fafc] disabled:opacity-40 transition"
            >
              ‹
            </button>
            <button
              onClick={() => setCurrentPage(1)}
              className={`grid h-8 min-w-[32px] px-2 place-items-center rounded-lg ${
                currentPage === 1
                  ? "bg-[#006b37] text-white shadow-sm"
                  : "border border-[#dfe7e1] text-[#334155] hover:bg-[#f8fafc]"
              }`}
            >
              1
            </button>
            <button
              onClick={() => setCurrentPage(2)}
              className={`grid h-8 min-w-[32px] px-2 place-items-center rounded-lg ${
                currentPage === 2
                  ? "bg-[#006b37] text-white shadow-sm"
                  : "border border-[#dfe7e1] text-[#334155] hover:bg-[#f8fafc]"
              }`}
            >
              2
            </button>
            <button
              onClick={() => setCurrentPage(3)}
              className={`grid h-8 min-w-[32px] px-2 place-items-center rounded-lg ${
                currentPage === 3
                  ? "bg-[#006b37] text-white shadow-sm"
                  : "border border-[#dfe7e1] text-[#334155] hover:bg-[#f8fafc]"
              }`}
            >
              3
            </button>
            <span className="px-1 text-[#94a3b8]">...</span>
            <button
              onClick={() => setCurrentPage(10)}
              className={`grid h-8 min-w-[32px] px-2 place-items-center rounded-lg ${
                currentPage === 10
                  ? "bg-[#006b37] text-white shadow-sm"
                  : "border border-[#dfe7e1] text-[#334155] hover:bg-[#f8fafc]"
              }`}
            >
              10
            </button>
            <button
              onClick={() => setCurrentPage((p) => Math.min(10, p + 1))}
              className="grid h-8 w-8 place-items-center rounded-lg border border-[#dfe7e1] text-[#64748b] hover:bg-[#f8fafc] transition"
            >
              ›
            </button>
          </div>
        </div>
      </div>

      {/* Alert Details Modal */}
      {selectedAlert && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm p-4 animate-in fade-in">
          <div className="w-full max-w-lg rounded-2xl border border-[#dfe7e1] bg-white p-6 shadow-2xl">
            <div className="flex items-start justify-between border-b border-[#edf0ed] pb-4">
              <div className="flex items-center gap-3">
                <span
                  className={`grid h-10 w-10 shrink-0 place-items-center rounded-full ${
                    selectedAlert.severity === "CRITICAL"
                      ? "bg-[#fee2e2] text-[#e11d48]"
                      : selectedAlert.severity === "WARNING"
                      ? "bg-[#ffedd5] text-[#ea580c]"
                      : "bg-[#eff6ff] text-[#2563eb]"
                  }`}
                >
                  <AlertTriangle size={20} strokeWidth={2.3} />
                </span>
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-bold text-[#64748b]">{selectedAlert.id}</span>
                    <span
                      className={`rounded px-2 py-0.5 text-[10px] font-bold ${
                        selectedAlert.severity === "CRITICAL"
                          ? "bg-[#ffe4e8] text-[#e11d48]"
                          : selectedAlert.severity === "WARNING"
                          ? "bg-[#fff7ed] text-[#ea580c]"
                          : "bg-[#eff6ff] text-[#2563eb]"
                      }`}
                    >
                      {selectedAlert.severity}
                    </span>
                  </div>
                  <h3 className="text-base font-bold text-[#111827] mt-0.5">
                    {selectedAlert.title}
                  </h3>
                </div>
              </div>
              <button
                onClick={() => setSelectedAlert(null)}
                className="grid h-8 w-8 place-items-center rounded-lg text-[#64748b] hover:bg-slate-100 transition"
              >
                <X size={18} />
              </button>
            </div>

            <div className="mt-4 space-y-3.5 text-xs">
              <div className="rounded-xl bg-[#f8faf9] p-3.5 border border-[#e5e9e6]">
                <div className="text-[11px] font-bold uppercase text-[#64748b]">Description</div>
                <div className="mt-1 text-sm font-semibold text-[#1f2937]">
                  {selectedAlert.description}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="rounded-xl border border-[#dfe7e1] p-3">
                  <div className="text-[11px] font-bold text-[#64748b]">Sensor & Device</div>
                  <div className="mt-1 font-bold text-[#111827]">{selectedAlert.device}</div>
                  <div className="text-xs text-[#64748b]">{selectedAlert.sensorType}</div>
                </div>

                <div className="rounded-xl border border-[#dfe7e1] p-3">
                  <div className="text-[11px] font-bold text-[#64748b]">Location</div>
                  <div className="mt-1 font-bold text-[#111827]">{selectedAlert.location}</div>
                  <div className="text-xs text-[#64748b]">{selectedAlert.subLocation}</div>
                </div>

                <div className="rounded-xl border border-[#dfe7e1] p-3">
                  <div className="text-[11px] font-bold text-[#64748b]">Sensor Reading</div>
                  <div className="mt-1 font-bold text-[#e11d48]">{selectedAlert.reading}</div>
                  <div className="text-[11px] text-[#64748b]">Threshold: {selectedAlert.threshold}</div>
                </div>

                <div className="rounded-xl border border-[#dfe7e1] p-3">
                  <div className="text-[11px] font-bold text-[#64748b]">Timestamp</div>
                  <div className="mt-1 font-bold text-[#111827]">{selectedAlert.time}</div>
                  <div className="text-[11px] text-[#64748b]">{selectedAlert.date}</div>
                </div>
              </div>

              <div className="flex items-center justify-between border-t border-[#edf0ed] pt-4">
                <div className="text-xs font-semibold text-[#64748b]">
                  Update Status:
                </div>
                <div className="flex gap-2">
                  <button
                    onClick={() => handleStatusChange(selectedAlert.id, "In Progress")}
                    className="rounded-lg border border-[#ea580c] bg-[#fff7ed] px-3 py-1.5 text-xs font-bold text-[#ea580c] hover:bg-[#ffedd5] transition"
                  >
                    In Progress
                  </button>
                  <button
                    onClick={() => handleStatusChange(selectedAlert.id, "Resolved")}
                    className="rounded-lg bg-[#006b37] px-3.5 py-1.5 text-xs font-bold text-white hover:bg-[#00522a] transition"
                  >
                    Mark Resolved
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}

function LegacyIncidentReportsPage({ highlightedReportId, setHighlightedReportId }) {
  const [reports, setReports] = useState([]);
  const [userMap, setUserMap] = useState({});
  const [searchTerm, setSearchTerm] = useState("");
  const [statusFilter, setStatusFilter] = useState("All Status");
  const [typeFilter, setTypeFilter] = useState("All Incident Types");
  const [locationFilter, setLocationFilter] = useState("All Locations");
  const previousReportIdsRef = useRef(new Set());

  useEffect(() => {
    if (!firebaseDatabase) return;

    const usersRef = dbRef(firebaseDatabase, "users");
    const usersUnsubscribe = onValue(usersRef, (snapshot) => {
      const value = snapshot.val() ?? {};
      const nextMap = Object.fromEntries(
        Object.entries(value).map(([uid, user]) => [uid, user?.displayName || user?.email || uid])
      );
      setUserMap(nextMap);
    });

    return () => usersUnsubscribe();
  }, []);

  useEffect(() => {
    if (!firebaseDatabase) return;

    const reportsRef = dbRef(firebaseDatabase, "incidentReports");
    const unsubscribe = onValue(reportsRef, (snapshot) => {
      const value = snapshot.val() ?? {};
      const reportEntries = Object.entries(value).map(([id, item]) => {
        const timestamp = getReportTimestamp(item);
        const createdAt = new Date(timestamp);
        const reporterName = userMap[item?.residentId] || item?.residentId || "Resident";

        return {
          id: `#INC-${String(id).slice(0, 8).toUpperCase()}`,
          type: item?.incidentType || "Others",
          desc: item?.description || "No description provided.",
          icon: "/incident-icons/landslide.png",
          iconBg: "bg-[#fff7ed] border border-[#ffedd5]",
          location: item?.location || "Unknown location",
          subLocation: item?.location || "Unknown location",
          reporter: reporterName,
          role: "Resident",
          date: createdAt.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }),
          time: createdAt.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", second: "2-digit" }),
          status: item?.status || "Pending",
          statusStyle:
            item?.status === "Resolved"
              ? "bg-[#ecfdf5] text-[#059669]"
              : item?.status === "In Progress"
              ? "bg-[#eff6ff] text-[#2563eb]"
              : item?.status === "Dismissed"
              ? "bg-[#f3e8ff] text-[#9333ea]"
              : "bg-[#fff7ed] text-[#ea580c]",
        };
      });

      setReports(reportEntries);
    });

    return () => unsubscribe();
  }, [userMap]);

  useEffect(() => {
    if (!highlightedReportId) return;

    const timer = setTimeout(() => {
      const row = document.getElementById(`report-row-${highlightedReportId}`);
      if (row) {
        row.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }, 180);

    return () => clearTimeout(timer);
  }, [highlightedReportId]);

  const stats = [
    { label: "Total Reports", value: String(reports.length), sub: "All time", icon: FileText, color: "text-[#f43f5e]", bg: "bg-[#ffeef0]" },
    { label: "Pending", value: String(reports.filter((row) => row.status === "Pending").length), sub: "Awaiting review", icon: Hourglass, color: "text-[#f59e0b]", bg: "bg-[#fffbeb]" },
    { label: "In Progress", value: String(reports.filter((row) => row.status === "In Progress").length), sub: "Being addressed", icon: Eye, color: "text-[#3b82f6]", bg: "bg-[#eff6ff]" },
    { label: "Resolved", value: String(reports.filter((row) => row.status === "Resolved").length), sub: "Successfully closed", icon: CheckCircle2, color: "text-[#10b981]", bg: "bg-[#ecfdf5]" },
    { label: "Dismissed", value: String(reports.filter((row) => row.status === "Dismissed").length), sub: "Not a hazard", icon: XCircle, color: "text-[#a855f7]", bg: "bg-[#f3e8ff]" },
  ];

  const filteredReports = reports.filter((row) => {
    const query = searchTerm.trim().toLowerCase();
    const matchesSearch =
      !query ||
      [
        row.id,
        row.type,
        row.desc,
        row.location,
        row.subLocation,
        row.reporter,
        row.role,
      ].some((value) => value.toLowerCase().includes(query));

    const matchesStatus = statusFilter === "All Status" || row.status === statusFilter;
    const matchesType = typeFilter === "All Incident Types" || row.type === typeFilter;
    const matchesLocation =
      locationFilter === "All Locations" || row.location.includes(locationFilter) || row.subLocation.includes(locationFilter);

    return matchesSearch && matchesStatus && matchesType && matchesLocation;
  });

  return (
    <div className="space-y-6">
      <div className="grid gap-4 grid-cols-1 sm:grid-cols-5">
        {stats.map((s) => {
          const IconComp = s.icon;
          return (
            <div
              key={s.label}
              className="flex items-center gap-3.5 rounded-xl border border-[#dfe7e1] bg-white p-4 shadow-[0_2px_8px_rgba(20,61,42,0.03)]"
            >
              <div className={`announcement-summary-icon grid h-12 w-12 shrink-0 place-items-center rounded-full ${s.bg} ${s.color}`}>
                <IconComp size={22} />
              </div>
              <div className="min-w-0">
                <div className="text-xl font-extrabold tracking-tight text-[#1e293b]">{s.value}</div>
                <div className="text-xs font-bold text-[#475569]">{s.label}</div>
                <div className="text-[10px] text-[#94a3b8]">{s.sub}</div>
              </div>
            </div>
          );
        })}
      </div>

      <section className="rounded-xl border border-[#dfe7e1] bg-white p-6 shadow-[0_4px_14px_rgba(20,61,42,0.03)]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#edf0ed] pb-5">
          <div className="flex flex-1 min-w-[220px] items-center gap-2 rounded-lg border border-[#dfe6e1] bg-white px-3.5 py-2 text-[#8b9690] shadow-sm">
            <Search size={16} className="text-[#64748b]" />
            <input
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full bg-transparent text-xs outline-none placeholder:text-[#94a3b8]"
              placeholder="Search reports..."
            />
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="rounded-lg border border-[#dfe6e1] bg-white px-3 py-2 text-xs font-medium text-[#475569] shadow-sm outline-none"
            >
              <option>All Status</option>
              <option>Pending</option>
              <option>In Progress</option>
              <option>Resolved</option>
              <option>Dismissed</option>
            </select>
            <select
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value)}
              className="rounded-lg border border-[#dfe6e1] bg-white px-3 py-2 text-xs font-medium text-[#475569] shadow-sm outline-none"
            >
              <option>All Incident Types</option>
              <option>Landslide / Soil Movement</option>
              <option>Flooding</option>
              <option>Rockfall / Debris</option>
              <option>Crack on Ground</option>
              <option>Blocked Drainage</option>
              <option>Fallen Tree</option>
              <option>Others</option>
            </select>
            <select
              value={locationFilter}
              onChange={(e) => setLocationFilter(e.target.value)}
              className="rounded-lg border border-[#dfe6e1] bg-white px-3 py-2 text-xs font-medium text-[#475569] shadow-sm outline-none"
            >
              <option>All Locations</option>
              <option>Purok 1</option>
              <option>Purok 2</option>
              <option>Purok 3</option>
              <option>Purok 4</option>
              <option>Purok 5</option>
              <option>Purok 6</option>
            </select>
            <button className="flex items-center gap-2 rounded-lg border border-[#dfe6e1] bg-white px-3.5 py-2 text-xs font-semibold text-[#334155] shadow-sm hover:bg-slate-50 transition">
              <CalendarDays size={15} className="text-[#475569]" /> May 20, 2025 - May 27, 2025
            </button>
          </div>
        </div>

        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[#e5e9e6] pb-3 text-[0.7rem] font-extrabold uppercase tracking-wider text-[#64748b]">
                <th className="pb-3 pr-4 font-extrabold">Report ID</th>
                <th className="pb-3 pr-4 font-extrabold">Incident Type</th>
                <th className="pb-3 pr-4 font-extrabold">Location</th>
                <th className="pb-3 pr-4 font-extrabold">Reported By</th>
                <th className="pb-3 pr-4 font-extrabold">Date & Time</th>
                <th className="pb-3 pr-4 font-extrabold">Status</th>
                <th className="pb-3 text-right font-extrabold">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#f0f3f1]">
              {filteredReports.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-sm text-[#64748b]">
                    No matching incident reports found.
                  </td>
                </tr>
              ) : (
                filteredReports.map((row) => (
                  <tr
                    id={`report-row-${row.id}`}
                    key={row.id}
                    onClick={() => setHighlightedReportId(row.id)}
                    className={`cursor-pointer transition ${highlightedReportId === row.id ? "bg-[#f3f4f6] ring-1 ring-[#cbd5e1]" : "hover:bg-[#f8faf8]"}`}
                  >
                    <td className="py-4 pr-4 font-extrabold text-[#006b37]">
                      {row.id}
                    </td>
                    <td className="py-4 pr-4">
                      <div className="flex items-center gap-3">
                        <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-full ${row.iconBg}`}>
                          {row.icon ? (
                            <img src={row.icon} alt={row.type} className="h-5 w-5 object-contain" />
                          ) : (
                            <row.lucideIcon size={18} className={row.lucideColor} />
                          )}
                        </span>
                        <div>
                          <div className="font-bold text-[#1e293b]">{row.type}</div>
                          <div className="whitespace-pre-line text-[11px] text-[#64748b]">{richTextToPlainText(row.desc)}</div>
                        </div>
                      </div>
                    </td>
                    <td className="py-4 pr-4">
                      <div className="font-semibold text-[#1e293b]">{row.location}</div>
                      <div className="text-[11px] text-[#64748b]">{row.subLocation}</div>
                    </td>
                    <td className="py-4 pr-4">
                      <div className="font-semibold text-[#1e293b]">{row.reporter}</div>
                      <div className="text-[11px] text-[#64748b]">{row.role}</div>
                    </td>
                    <td className="py-4 pr-4">
                      <div className="text-[#334155]">{row.date}</div>
                      <div className="text-[11px] text-[#64748b]">{row.time}</div>
                    </td>
                    <td className="py-4 pr-4">
                      <span className={`inline-block rounded-md px-2.5 py-1 text-[11px] font-bold ${row.statusStyle}`}>
                        {row.status}
                      </span>
                    </td>
                    <td className="py-4 text-right">
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          title="View details"
                          className="grid h-8 w-8 place-items-center rounded-lg border border-[#e2e8f0] text-[#64748b] hover:bg-slate-50 transition"
                        >
                          <Eye size={15} />
                        </button>
                        <button
                          title="More options"
                          className="grid h-8 w-8 place-items-center rounded-lg border border-[#e2e8f0] text-[#64748b] hover:bg-slate-50 transition"
                        >
                          <MoreVertical size={15} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-between gap-4 border-t border-[#edf0ed] pt-4 text-xs text-[#64748b]">
          <div>Showing 1 to 7 of 18 reports</div>
          <div className="flex items-center gap-1.5">
            <button className="grid h-8 w-8 place-items-center rounded-lg border border-[#e2e8f0] bg-white text-[#64748b] hover:bg-slate-50 transition">
              &lt;
            </button>
            <button className="grid h-8 w-8 place-items-center rounded-lg bg-[#006b37] text-white font-bold shadow-sm">
              1
            </button>
            <button className="grid h-8 w-8 place-items-center rounded-lg border border-[#e2e8f0] bg-white text-[#64748b] hover:bg-slate-50 transition">
              2
            </button>
            <button className="grid h-8 w-8 place-items-center rounded-lg border border-[#e2e8f0] bg-white text-[#64748b] hover:bg-slate-50 transition">
              3
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}

function IncidentReportsPage({ highlightedReportId, setHighlightedReportId }) {
  const [reports, setReports] = useState([]);
  const [userMap, setUserMap] = useState({});
  const [searchTerm, setSearchTerm] = useState("");
  const [statusFilter, setStatusFilter] = useState("All");
  const [typeFilter, setTypeFilter] = useState("All");
  const [currentPage, setCurrentPage] = useState(1);
  const [selectedReport, setSelectedReport] = useState(null);
  const [selectedStatus, setSelectedStatus] = useState("Pending");
  const [dismissReason, setDismissReason] = useState("");
  const [saveState, setSaveState] = useState({ saving: false, error: "" });
  const pageSize = 7;

  useEffect(() => {
    if (!firebaseDatabase) return undefined;
    return onValue(dbRef(firebaseDatabase, "users"), (snapshot) => {
      const value = snapshot.val() ?? {};
      setUserMap(Object.fromEntries(Object.entries(value).map(([uid, user]) => [
        uid,
        user?.displayName || user?.name || user?.email || "Resident",
      ])));
    });
  }, []);

  useEffect(() => {
    if (!firebaseDatabase) return undefined;
    return onValue(dbRef(firebaseDatabase, "incidentReports"), (snapshot) => {
      const value = snapshot.val() ?? {};
      setReports(Object.entries(value).map(([firebaseId, item]) => {
        const timestamp = getReportTimestamp(item);
        const createdAt = timestamp ? new Date(timestamp) : null;
        return {
          firebaseId,
          displayId: `#INC-${String(firebaseId).slice(0, 8).toUpperCase()}`,
          type: item?.incidentType?.trim() || "Other incident",
          description: item?.description?.trim() || "No description provided.",
          location: item?.location?.trim() || "Location not provided",
          reporter: userMap[item?.residentId] || "Resident",
          imageUrl: item?.imageUrl || item?.photoUrl || "",
          date: createdAt ? createdAt.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "Date unavailable",
          time: createdAt ? createdAt.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }) : "",
          timestamp,
          status: item?.status === "Pending Review" ? "Pending" : item?.status || "Pending",
          dismissalReason: item?.dismissalReason || "",
        };
      }).sort((a, b) => b.timestamp - a.timestamp));
    });
  }, [userMap]);

  const incidentTypes = useMemo(() => [...new Set(reports.map((report) => report.type))].sort(), [reports]);
  const filteredReports = useMemo(() => reports.filter((report) => {
    const query = searchTerm.trim().toLowerCase();
    const matchesSearch = !query || [report.type, report.description, report.location, report.reporter]
      .some((value) => String(value).toLowerCase().includes(query));
    return matchesSearch
      && (statusFilter === "All" || report.status === statusFilter)
      && (typeFilter === "All" || report.type === typeFilter);
  }), [reports, searchTerm, statusFilter, typeFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredReports.length / pageSize));
  const safePage = Math.min(currentPage, totalPages);
  const pageReports = filteredReports.slice((safePage - 1) * pageSize, safePage * pageSize);
  const firstShown = filteredReports.length ? ((safePage - 1) * pageSize) + 1 : 0;
  const lastShown = Math.min(safePage * pageSize, filteredReports.length);

  useEffect(() => setCurrentPage(1), [searchTerm, statusFilter, typeFilter]);

  useEffect(() => {
    if (!highlightedReportId) return;
    const matchingReport = reports.find((report) => report.displayId === highlightedReportId || report.firebaseId === highlightedReportId);
    if (!matchingReport) return;
    const filteredIndex = filteredReports.findIndex((report) => report.firebaseId === matchingReport.firebaseId);
    if (filteredIndex >= 0) setCurrentPage(Math.floor(filteredIndex / pageSize) + 1);
  }, [highlightedReportId, reports, filteredReports]);

  const statusClasses = (status) => {
    if (status === "Resolved") return "border-[#b9dfc7] bg-[#eff8f2] text-[#166534]";
    if (status === "In Progress") return "border-[#cddbd1] bg-[#f3f7f4] text-[#315c40]";
    if (status === "Dismissed") return "border-[#d8dde0] bg-[#f6f7f7] text-[#59636a]";
    return "border-[#d9ddda] bg-white text-[#4b5563]";
  };

  const openReport = (report) => {
    setSelectedReport(report);
    setSelectedStatus(report.status);
    setDismissReason(report.dismissalReason);
    setSaveState({ saving: false, error: "" });
    setHighlightedReportId?.(report.displayId);
  };

  const saveReportStatus = async () => {
    if (!selectedReport || !firebaseDatabase) return;
    if (selectedStatus === "Dismissed" && !dismissReason.trim()) {
      setSaveState({ saving: false, error: "Please provide a reason for dismissing this report." });
      return;
    }
    setSaveState({ saving: true, error: "" });
    try {
      const changes = { status: selectedStatus };
      if (selectedStatus === "Dismissed") changes.dismissalReason = dismissReason.trim();
      await update(dbRef(firebaseDatabase, `incidentReports/${selectedReport.firebaseId}`), changes);
      setSelectedReport((report) => ({ ...report, ...changes }));
      toast.success("Report status updated");
      setSaveState({ saving: false, error: "" });
    } catch (error) {
      setSaveState({ saving: false, error: error?.message || "Unable to update this report. Please try again." });
    }
  };

  const stats = [
    ["Pending Review", reports.filter((report) => report.status === "Pending").length, "Awaiting BDRRMC review", Hourglass],
    ["In Progress", reports.filter((report) => report.status === "In Progress").length, "Currently being addressed", Eye],
    ["Resolved", reports.filter((report) => report.status === "Resolved").length, "Successfully addressed", CheckCircle2],
  ];

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        {stats.map(([label, value, description, Icon]) => (
          <div key={label} className="flex min-h-[104px] items-center gap-4 rounded-xl border border-[#dfe7e1] bg-white p-5 shadow-[0_2px_8px_rgba(20,61,42,0.03)]">
            <span className="grid h-11 w-11 shrink-0 place-items-center rounded-lg bg-[#edf6f0] text-[#176b3a]"><Icon size={21} /></span>
            <div>
              <p className="text-2xl font-bold tracking-tight text-[#17211b]">{value}</p>
              <p className="text-sm font-semibold text-[#34433a]">{label}</p>
              <p className="mt-0.5 text-xs text-[#718078]">{description}</p>
            </div>
          </div>
        ))}
      </div>

      <section className="rounded-xl border border-[#dfe7e1] bg-white p-4 shadow-[0_4px_14px_rgba(20,61,42,0.03)] sm:p-6">
        <div className="mb-5">
          <h2 className="text-lg font-bold text-[#17211b]">Resident Reports</h2>
          <p className="mt-1 text-xs text-[#718078]">{reports.length} {reports.length === 1 ? "report" : "reports"} submitted by residents</p>
        </div>

        <div className="flex flex-wrap gap-3 border-b border-[#edf0ed] pb-5">
          <label className="flex min-w-[220px] flex-1 items-center gap-2 rounded-lg border border-[#dfe6e1] px-3.5 py-2 text-[#64748b] shadow-sm">
            <Search size={16} />
            <input value={searchTerm} onChange={(event) => setSearchTerm(event.target.value)} placeholder="Search reports" aria-label="Search reports" className="w-full bg-transparent text-xs text-[#334155] outline-none placeholder:text-[#94a3b8]" />
          </label>
          <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)} aria-label="Filter by status" className="rounded-lg border border-[#dfe6e1] bg-white px-3 py-2 text-xs font-medium text-[#475569] shadow-sm outline-none">
            <option value="All">All statuses</option><option value="Pending">Pending Review</option><option>In Progress</option><option>Resolved</option><option>Dismissed</option>
          </select>
          <select value={typeFilter} onChange={(event) => setTypeFilter(event.target.value)} aria-label="Filter by incident type" className="rounded-lg border border-[#dfe6e1] bg-white px-3 py-2 text-xs font-medium text-[#475569] shadow-sm outline-none">
            <option value="All">All incident types</option>
            {incidentTypes.map((type) => <option key={type}>{type}</option>)}
          </select>
        </div>

        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[760px] text-left text-xs">
            <thead><tr className="border-b border-[#e5e9e6] text-[0.7rem] font-bold uppercase tracking-wider text-[#64748b]">
              <th className="pb-3 pr-4">Incident</th><th className="pb-3 pr-4">Location</th><th className="pb-3 pr-4">Reported By</th><th className="pb-3 pr-4">Date &amp; Time</th><th className="pb-3 pr-4">Status</th><th className="pb-3 text-right">Action</th>
            </tr></thead>
            <tbody className="divide-y divide-[#f0f3f1]">
              {!pageReports.length ? <tr><td colSpan={6} className="py-10 text-center text-sm text-[#64748b]">No matching incident reports found.</td></tr> : pageReports.map((report) => (
                <tr id={`report-row-${report.displayId}`} key={report.firebaseId} className={highlightedReportId === report.displayId ? "bg-[#f3f8f5]" : "hover:bg-[#f8faf8]"}>
                  <td className="py-4 pr-4"><div className="flex items-center gap-3"><span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-[#edf6f0] text-[#176b3a]"><FileText size={17} /></span><div className="min-w-0"><p className="font-bold text-[#1e293b]">{report.type}</p><p className="max-w-[300px] truncate text-[11px] text-[#64748b]">{report.description}</p></div></div></td>
                  <td className="py-4 pr-4 font-semibold text-[#1e293b]">{report.location}</td>
                  <td className="py-4 pr-4 font-semibold text-[#1e293b]">{report.reporter}</td>
                  <td className="py-4 pr-4"><p className="text-[#334155]">{report.date}</p><p className="text-[11px] text-[#64748b]">{report.time}</p></td>
                  <td className="py-4 pr-4"><span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold ${statusClasses(report.status)}`}><span className="h-1.5 w-1.5 rounded-full bg-current" />{report.status === "Pending" ? "Pending Review" : report.status}</span></td>
                  <td className="py-4 text-right"><button onClick={() => openReport(report)} className="rounded-lg border border-[#bdd4c5] px-3 py-2 font-semibold text-[#176b3a] transition hover:bg-[#edf6f0]">View Report</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-between gap-4 border-t border-[#edf0ed] pt-4 text-xs text-[#64748b]">
          <p>Showing {firstShown} to {lastShown} of {filteredReports.length} reports</p>
          <div className="flex items-center gap-1.5">
            <button disabled={safePage === 1} onClick={() => setCurrentPage((page) => Math.max(1, page - 1))} aria-label="Previous page" className="grid h-8 w-8 place-items-center rounded-lg border border-[#e2e8f0] disabled:opacity-40">&lt;</button>
            {Array.from({ length: totalPages }, (_, index) => index + 1).map((page) => <button key={page} onClick={() => setCurrentPage(page)} className={`grid h-8 w-8 place-items-center rounded-lg font-semibold ${page === safePage ? "bg-[#176b3a] text-white" : "border border-[#e2e8f0] bg-white"}`}>{page}</button>)}
            <button disabled={safePage === totalPages} onClick={() => setCurrentPage((page) => Math.min(totalPages, page + 1))} aria-label="Next page" className="grid h-8 w-8 place-items-center rounded-lg border border-[#e2e8f0] disabled:opacity-40">&gt;</button>
          </div>
        </div>
      </section>

      {selectedReport && <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0f1f17]/45 p-4" onMouseDown={(event) => event.target === event.currentTarget && setSelectedReport(null)}>
        <div role="dialog" aria-modal="true" aria-labelledby="report-details-title" className="max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-2xl border border-[#dfe7e1] bg-white shadow-2xl">
          <header className="sticky top-0 z-10 flex items-start justify-between border-b border-[#e8eeea] bg-white px-5 py-4 sm:px-6">
            <div><p className="text-xs font-semibold uppercase tracking-wide text-[#176b3a]">Incident report</p><h2 id="report-details-title" className="mt-1 text-xl font-bold text-[#17211b]">{selectedReport.type}</h2></div>
            <button onClick={() => setSelectedReport(null)} aria-label="Close report details" className="grid h-9 w-9 place-items-center rounded-lg text-[#64748b] hover:bg-[#f1f5f2]"><X size={19} /></button>
          </header>
          <div className="space-y-6 p-5 sm:p-6">
            <div className="grid gap-4 sm:grid-cols-2">
              {[ ["Resident", selectedReport.reporter], ["Location", selectedReport.location], ["Submitted", `${selectedReport.date}${selectedReport.time ? ` at ${selectedReport.time}` : ""}`], ["Report ID", selectedReport.displayId] ].map(([label, value]) => <div key={label}><p className="text-xs font-medium text-[#718078]">{label}</p><p className="mt-1 text-sm font-semibold text-[#26332b]">{value}</p></div>)}
            </div>
            <div><p className="text-xs font-medium text-[#718078]">Incident description</p><p className="mt-2 whitespace-pre-wrap rounded-xl border border-[#e5ebe7] bg-[#f8faf9] p-4 text-sm leading-6 text-[#34433a]">{selectedReport.description}</p></div>
            <div><p className="mb-2 text-xs font-medium text-[#718078]">Attached photo</p>{selectedReport.imageUrl ? <><img src={selectedReport.imageUrl} alt={`Attachment for ${selectedReport.type}`} className="max-h-72 w-full rounded-xl border border-[#e1e7e3] bg-[#f6f8f7] object-contain" onError={(event) => { event.currentTarget.style.display = "none"; event.currentTarget.nextElementSibling?.classList.remove("hidden"); }} /><p className="hidden rounded-xl border border-[#e1e7e3] bg-[#f8faf9] p-4 text-sm text-[#718078]">The attached photo is unavailable.</p></> : <p className="text-sm text-[#718078]">No photo was provided.</p>}</div>
            <div className="border-t border-[#e8eeea] pt-5">
              <h3 className="text-sm font-bold text-[#26332b]">Report status</h3><p className="mt-1 text-xs text-[#718078]">Update how BDRRMC is handling this report.</p>
              <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">{["Pending", "In Progress", "Resolved", "Dismissed"].map((status) => <button key={status} onClick={() => { setSelectedStatus(status); setSaveState({ saving: false, error: "" }); }} className={`rounded-lg border px-3 py-2.5 text-xs font-semibold ${selectedStatus === status ? "border-[#176b3a] bg-[#edf6f0] text-[#176b3a] ring-1 ring-[#176b3a]" : "border-[#dfe6e1] text-[#59665e] hover:bg-[#f7f9f8]"}`}>{status === "Pending" ? "Pending Review" : status}</button>)}</div>
              {selectedStatus === "Dismissed" && <div className="mt-4"><label htmlFor="dismiss-reason" className="text-xs font-semibold text-[#34433a]">Reason for dismissal <span className="text-[#b42318]">*</span></label><textarea id="dismiss-reason" rows={3} value={dismissReason} onChange={(event) => setDismissReason(event.target.value)} placeholder="Explain why this report is being dismissed" className="mt-2 w-full resize-none rounded-lg border border-[#d9e1dc] px-3 py-2.5 text-sm outline-none focus:border-[#176b3a] focus:ring-2 focus:ring-[#176b3a]/10" /></div>}
              {saveState.error && <p role="alert" className="mt-3 text-sm font-medium text-[#b42318]">{saveState.error}</p>}
              <div className="mt-5 flex justify-end gap-3"><button onClick={() => setSelectedReport(null)} className="rounded-lg border border-[#d9e1dc] px-4 py-2.5 text-sm font-semibold text-[#526057] hover:bg-[#f7f9f8]">Cancel</button><button disabled={saveState.saving} onClick={saveReportStatus} className="rounded-lg bg-[#176b3a] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#11542d] disabled:opacity-60">{saveState.saving ? "Saving..." : "Save Changes"}</button></div>
            </div>
          </div>
        </div>
      </div>}
    </div>
  );
}

function SafeAnnouncementsPage({ announcementFormOpen, setAnnouncementFormOpen }) {
  const [announcements, setAnnouncements] = useState([]);
  const [searchTerm, setSearchTerm] = useState("");
  const [statusFilter, setStatusFilter] = useState("All Status");
  const [typeFilter, setTypeFilter] = useState("All Types");
  const [priorityFilter, setPriorityFilter] = useState("All Priority");
  const [form, setForm] = useState({
    title: "",
    message: "",
    type: "Weather Advisory",
    priority: "High",
    status: "Published",
    scheduledAt: "",
  });
  const [titleSuggestionsOpen, setTitleSuggestionsOpen] = useState(false);
  const [savedTitles, setSavedTitles] = useState(() => {
    try {
      const stored = localStorage.getItem("slopeSenseAnnouncementTitles");
      return stored ? JSON.parse(stored) : [];
    } catch {
      return [];
    }
  });
  const [softDeletedIds, setSoftDeletedIds] = useState(() => {
    try {
      const stored = localStorage.getItem("slopeSenseDeletedAnnouncements");
      return stored ? JSON.parse(stored) : [];
    } catch {
      return [];
    }
  });
  const [selectedAnnouncement, setSelectedAnnouncement] = useState(null);
  const [menuAnnouncementId, setMenuAnnouncementId] = useState(null);
  const [announcementToArchive, setAnnouncementToArchive] = useState(null);
  const [announcementToRestore, setAnnouncementToRestore] = useState(null);
  const [announcementToDelete, setAnnouncementToDelete] = useState(null);
  const messageEditorRef = useRef(null);

  const announcementTypeMeta = {
    "Weather Advisory": { icon: CloudRain, accent: "bg-[#fef2f2] text-[#ef4444]", defaultTitle: "Heavy Rainfall Advisory" },
    "Safety Reminder": { icon: Shield, accent: "bg-[#ecfdf5] text-[#059669]", defaultTitle: "Safety Reminder Notice" },
    "System Update": { icon: Settings, accent: "bg-[#eff6ff] text-[#2563eb]", defaultTitle: "System Update Notice" },
    Information: { icon: FileText, accent: "bg-[#fff7ed] text-[#ea580c]", defaultTitle: "Slope Safety Information" },
    Event: { icon: CalendarDays, accent: "bg-[#f5f3ff] text-[#7c3aed]", defaultTitle: "Community Safety Event" },
  };
  const selectedAnnouncementType = announcementTypeMeta[form.type] || announcementTypeMeta["Weather Advisory"];
  const SelectedAnnouncementIcon = selectedAnnouncementType.icon;

  useEffect(() => {
    try {
      localStorage.setItem("slopeSenseAnnouncementTitles", JSON.stringify(savedTitles));
    } catch {
      // ignore storage write failures
    }
  }, [savedTitles]);

  useEffect(() => {
    try {
      localStorage.setItem("slopeSenseDeletedAnnouncements", JSON.stringify(softDeletedIds));
    } catch {
      // ignore storage write failures
    }
  }, [softDeletedIds]);

  const saveTitleToHistory = useCallback((nextTitle) => {
    const cleanTitle = (nextTitle || "").trim();
    if (!cleanTitle) return;

    setSavedTitles((prev) => {
      const unique = prev.filter((item) => item.toLowerCase() !== cleanTitle.toLowerCase());
      return [cleanTitle, ...unique].slice(0, 12);
    });
  }, []);

  const removeTitleFromHistory = useCallback((titleToRemove) => {
    setSavedTitles((prev) => prev.filter((item) => item !== titleToRemove));
  }, []);

  const typeTitleSuggestions = useMemo(() => {
    const typeDefault = announcementTypeMeta[form.type]?.defaultTitle;
    const items = [
      ...(typeDefault ? [typeDefault] : []),
      ...savedTitles,
    ];

    const query = form.title.trim().toLowerCase();
    if (!query) return [...new Set(items)].slice(0, 6);

    return [...new Set(items.filter((item) => item.toLowerCase().includes(query)))].slice(0, 6);
  }, [form.type, form.title, savedTitles]);

  const handleTypeChange = useCallback((nextType) => {
    const nextDefaultTitle = announcementTypeMeta[nextType]?.defaultTitle || "";
    setForm((prev) => ({
      ...prev,
      type: nextType,
      title: nextDefaultTitle,
    }));
    setTitleSuggestionsOpen(true);
  }, []);

  const stripRichTextToPlainText = useCallback((value = "") => {
    if (!value) return "";

    return value
      .replace(/<li[^>]*>/gi, "\n• ")
      .replace(/<\/?ol[^>]*>/gi, "\n")
      .replace(/<\/?ul[^>]*>/gi, "\n")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/?p\s*>/gi, "\n")
      .replace(/<\/?div\s*>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }, []);

  const updateMessageEditorFromState = useCallback(() => {
    const editor = messageEditorRef.current;
    if (!editor) return;
    if (editor.innerHTML !== (form.message || "")) {
      editor.innerHTML = form.message || "";
    }
  }, [form.message]);

  useEffect(() => {
    if (!firebaseDatabase) return;

    const announcementsRef = dbRef(firebaseDatabase, "announcements");
    const unsubscribe = onValue(announcementsRef, (snapshot) => {
      const value = snapshot.val() ?? {};
      const rows = Object.entries(value)
        .map(([id, item]) => ({
          id,
          title: item?.title || "Untitled announcement",
          desc: item?.description || item?.message || "No description provided.",
          plainDesc: stripRichTextToPlainText(item?.description || item?.message || "No description provided."),
          type: item?.type || "Information",
          priority: item?.priority || "Medium",
          status: item?.status || "Published",
          scheduledAt: item?.scheduledAt || null,
          publishedAt: item?.publishedAt || null,
          createdAt: Number(item?.createdAt || Date.now()),
        }))
        .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

      setAnnouncements(rows);
    });

    return () => unsubscribe();
  }, []);

  const displayAnnouncements = announcements.map((row) => {
    const isArchived = row.status === "Archived";
    const isScheduled = row.status === "Scheduled" || (row.scheduledAt && Number(row.scheduledAt) > Date.now());
    const computedStatus = isArchived ? "Archived" : isScheduled ? "Scheduled" : "Published";
    const typeIcons = {
      "Weather Advisory": CloudRain,
      "Safety Reminder": Shield,
      "System Update": Settings,
      "Information": FileText,
      Event: CalendarDays,
    };
    const typeColors = {
      "Weather Advisory": "bg-[#fff1f2] text-[#b42318] border border-[#fecdd3]",
      "Safety Reminder": "bg-[#edf6f0] text-[#176b3a] border border-[#d5e8da]",
      "System Update": "bg-[#edf6f0] text-[#176b3a] border border-[#d5e8da]",
      Information: "bg-[#edf6f0] text-[#176b3a] border border-[#d5e8da]",
      Event: "bg-[#edf6f0] text-[#176b3a] border border-[#d5e8da]",
    };
    const iconMap = {
      "Weather Advisory": AlertTriangle,
      "Safety Reminder": Shield,
      "System Update": Info,
      Information: Mountain,
      Event: Calendar,
    };
    const priorityStyleMap = {
      High: "bg-[#fff1f2] text-[#b42318] border border-[#fecdd3]",
      Medium: "bg-[#f4f7f5] text-[#526057] border border-[#dfe7e1]",
      Low: "bg-[#f4f7f5] text-[#526057] border border-[#dfe7e1]",
    };
    const statusStyleMap = {
      Published: "bg-[#edf6f0] text-[#176b3a] border border-[#d5e8da]",
      Scheduled: "bg-[#f4f7f5] text-[#526057] border border-[#dfe7e1]",
      Archived: "bg-[#f4f7f5] text-[#718078] border border-[#dfe7e1]",
    };

    return {
      ...row,
      icon: iconMap[row.type] || Megaphone,
      iconBg: typeColors[row.type] || "bg-[#f1f5f9] text-[#64748b] border border-[#e2e8f0]",
      typeIcon: typeIcons[row.type] || Megaphone,
      priorityStyle: priorityStyleMap[row.priority] || priorityStyleMap.Medium,
      status: computedStatus,
      statusStyle: statusStyleMap[computedStatus] || statusStyleMap.Published,
      date: row.scheduledAt && computedStatus === "Scheduled"
        ? new Date(Number(row.scheduledAt)).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
        : row.publishedAt
          ? new Date(Number(row.publishedAt)).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
          : new Date(Number(row.createdAt)).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }),
      time: row.scheduledAt && computedStatus === "Scheduled"
        ? new Date(Number(row.scheduledAt)).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
        : row.publishedAt
          ? new Date(Number(row.publishedAt)).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
          : new Date(Number(row.createdAt)).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }),
    };
  });

  const visibleAnnouncements = displayAnnouncements.filter((row) => !softDeletedIds.includes(row.id));

  useEffect(() => {
    if (announcementFormOpen) {
      updateMessageEditorFromState();
    }
  }, [announcementFormOpen]);

  const stats = [
    { label: "Total Announcements", value: String(visibleAnnouncements.length), sub: "All time", icon: Megaphone, color: "text-[#176b3a]", bg: "bg-[#edf6f0]" },
    { label: "Published", value: String(visibleAnnouncements.filter((row) => row.status === "Published").length), sub: "Active and visible", icon: Send, color: "text-[#176b3a]", bg: "bg-[#edf6f0]" },
    { label: "Scheduled", value: String(visibleAnnouncements.filter((row) => row.status === "Scheduled").length), sub: "To be published", icon: Clock, color: "text-[#526057]", bg: "bg-[#f4f7f5]" },
    { label: "Archived", value: String(visibleAnnouncements.filter((row) => row.status === "Archived").length), sub: "No longer visible", icon: Archive, color: "text-[#718078]", bg: "bg-[#f4f7f5]" },
  ];

  const filteredAnnouncements = visibleAnnouncements.filter((row) => {
    const query = searchTerm.trim().toLowerCase();
    const matchesSearch =
      !query ||
      [row.title, row.desc, row.type, row.priority, row.status].some((value) =>
        value.toLowerCase().includes(query)
      );

    const matchesStatus = statusFilter === "All Status" || row.status === statusFilter;
    const matchesType = typeFilter === "All Types" || row.type === typeFilter;
    const matchesPriority = priorityFilter === "All Priority" || row.priority === priorityFilter;

    return matchesSearch && matchesStatus && matchesType && matchesPriority;
  });

  const handleSoftDelete = useCallback((announcementId) => {
    setSoftDeletedIds((prev) => (prev.includes(announcementId) ? prev : [...prev, announcementId]));
    setMenuAnnouncementId(null);
    setAnnouncementToDelete(null);
    toast.success("Announcement hidden from the app view.", {
      description: "The original Firebase post remains intact.",
    });
  }, []);

  const handleArchiveAnnouncement = useCallback(async (announcement) => {
    if (!announcement || !firebaseDatabase) {
      toast.error("Database is not configured.");
      return;
    }

    try {
      const payload = {
        title: announcement.title,
        description: announcement.desc || announcement.description || announcement.message || "",
        type: announcement.type,
        priority: announcement.priority,
        status: "Archived",
        createdAt: Number(announcement.createdAt || Date.now()),
        publishedAt: announcement.publishedAt ?? null,
        scheduledAt: announcement.scheduledAt ?? null,
        archivedAt: Date.now(),
      };

      await set(dbRef(firebaseDatabase, `announcements/${announcement.id}`), payload);

      setMenuAnnouncementId(null);
      setAnnouncementToArchive(null);
      toast.success("Announcement archived.", {
        description: "It is hidden from the resident app until restored.",
      });
    } catch (error) {
      toast.error("Unable to archive announcement.", {
        description: error?.message || "Please try again.",
      });
    }
  }, []);

  const handleRestoreAnnouncement = useCallback(async (announcement) => {
    if (!announcement || !firebaseDatabase) {
      toast.error("Database is not configured.");
      return;
    }

    try {
      const nextStatus = announcement.scheduledAt && Number(announcement.scheduledAt) > Date.now() ? "Scheduled" : "Published";
      const payload = {
        title: announcement.title,
        description: announcement.desc || announcement.description || announcement.message || "",
        type: announcement.type,
        priority: announcement.priority,
        status: nextStatus,
        createdAt: Number(announcement.createdAt || Date.now()),
        publishedAt: nextStatus === "Published" ? Number(announcement.publishedAt || Date.now()) : null,
        scheduledAt: nextStatus === "Scheduled" ? Number(announcement.scheduledAt || Date.now()) : null,
        archivedAt: null,
      };

      await set(dbRef(firebaseDatabase, `announcements/${announcement.id}`), payload);

      setMenuAnnouncementId(null);
      setAnnouncementToRestore(null);
      toast.success("Announcement restored.", {
        description: "It is active again and visible to residents.",
      });
    } catch (error) {
      toast.error("Unable to restore announcement.", {
        description: error?.message || "Please try again.",
      });
    }
  }, []);

  const normalizePastedAnnouncementText = useCallback((rawText = "") => {
    if (!rawText) return "";

    const withHtmlDecoded = rawText
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'");

    const withoutHtmlTags = withHtmlDecoded
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/?p\s*>/gi, "\n")
      .replace(/<\/?div\s*>/gi, "\n")
      .replace(/<li[^>]*>/gi, "\n• ")
      .replace(/<\/?ul\s*>|<\/?ol\s*>/gi, "\n")
      .replace(/<\/?(b|strong|u|i|em|span|font|h[1-6]|blockquote)[^>]*>/gi, "")
      .replace(/<[^>]+>/g, "")
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n[ \t]+/g, "\n")
      .trim();

    return withoutHtmlTags;
  }, []);

  const handleAnnouncementMessagePaste = useCallback((event) => {
    const clipboardText = event.clipboardData.getData("text/plain");
    const clipboardHtml = event.clipboardData.getData("text/html");
    const pastedValue = normalizePastedAnnouncementText(clipboardHtml || clipboardText || "");

    if (!pastedValue) return;

    event.preventDefault();
    const editor = messageEditorRef.current;
    if (!editor) return;

    const selection = window.getSelection();
    if (selection && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0);
      range.deleteContents();
      const textNode = document.createTextNode(pastedValue);
      range.insertNode(textNode);
      range.setStartAfter(textNode);
      range.setEndAfter(textNode);
      selection.removeAllRanges();
      selection.addRange(range);
    } else {
      editor.focus();
      document.execCommand("insertText", false, pastedValue);
    }

    setForm((prev) => ({ ...prev, message: editor.innerHTML }));
  }, [normalizePastedAnnouncementText]);

  const savedEditorSelectionRef = useRef(null);

  const saveEditorSelection = useCallback(() => {
    const editor = messageEditorRef.current;
    if (!editor) return;

    const selection = window.getSelection && window.getSelection();
    if (!selection || selection.rangeCount === 0) {
      savedEditorSelectionRef.current = null;
      return;
    }

    const range = selection.getRangeAt(0);
    if (editor.contains(range.startContainer) && editor.contains(range.endContainer)) {
      savedEditorSelectionRef.current = range.cloneRange();
    } else {
      savedEditorSelectionRef.current = null;
    }
  }, []);

  const restoreEditorSelection = useCallback(() => {
    const editor = messageEditorRef.current;
    if (!editor) return;

    const selection = window.getSelection && window.getSelection();
    const savedRange = savedEditorSelectionRef.current;

    if (selection && savedRange) {
      selection.removeAllRanges();
      selection.addRange(savedRange.cloneRange());
    }

    editor.focus();
  }, []);

  const syncEditorMessage = useCallback((sourceHtml) => {
    const editor = messageEditorRef.current;
    if (!editor) return;

    const html = sourceHtml ?? editor.innerHTML ?? "";
    setForm((prev) => ({ ...prev, message: html }));
  }, []);

  const placeCaretAtElement = useCallback((element) => {
    const editor = messageEditorRef.current;
    if (!editor || !element) return;

    const selection = window.getSelection && window.getSelection();
    if (!selection) return;

    const range = document.createRange();
    range.selectNodeContents(element);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
    editor.focus();
  }, []);

  const handleEditorKeyDown = useCallback((event) => {
    if (event.key !== "Enter") return;

    const editor = messageEditorRef.current;
    if (!editor) return;

    const selection = window.getSelection && window.getSelection();
    if (!selection || selection.rangeCount === 0) {
      syncEditorMessage(editor.innerHTML ?? "");
      return;
    }

    const range = selection.getRangeAt(0);
    const currentListItem = range.startContainer.nodeType === Node.ELEMENT_NODE
      ? range.startContainer.closest("li")
      : range.startContainer.parentElement?.closest("li");

    if (!currentListItem) {
      return;
    }

    const list = currentListItem.parentElement;
    if (!list || !["UL", "OL"].includes(list.tagName)) {
      return;
    }

    const isEmpty = currentListItem.textContent.trim().length === 0;
    if (isEmpty) {
      event.preventDefault();
      const exitCmd = list.tagName === "UL" ? "insertUnorderedList" : "insertOrderedList";
      try {
        document.execCommand(exitCmd, false, null);
      } catch {
        // Ignore unsupported command.
      }
      syncEditorMessage(editor.innerHTML ?? "");
    }
  }, [syncEditorMessage]);

  const applyMessageCommand = useCallback((command) => {
    const editor = messageEditorRef.current;
    if (!editor) return;

    restoreEditorSelection();

    try {
      if (typeof document !== "undefined" && typeof document.execCommand === "function") {
        document.execCommand(command, false, null);
      }
    } catch {
      // Ignore unsupported native editor commands.
    }

    syncEditorMessage(editor.innerHTML ?? "");
  }, [restoreEditorSelection, syncEditorMessage]);

  const handleSubmit = async (event) => {
    event.preventDefault();

    const title = form.title.trim();
    const message = form.message.trim();

    if (!title || !message) {
      toast.error("Announcement title and message are required.");
      return;
    }

    if (form.status === "Scheduled" && !form.scheduledAt) {
      toast.error("Select a schedule date and time for scheduled announcements.");
      return;
    }

    if (!firebaseDatabase) {
      toast.error("Firebase is not configured.");
      return;
    }

    try {
      const timestamp = Date.now();
      const scheduledValue = form.status === "Scheduled" ? new Date(form.scheduledAt).getTime() : null;

      const announcementRef = push(dbRef(firebaseDatabase, "announcements"));
      const sanitizedMessage = message.trim();

      await set(announcementRef, {
        title,
        description: sanitizedMessage,
        type: form.type,
        priority: form.priority,
        status: form.status,
        createdAt: timestamp,
        publishedAt: form.status === "Published" ? timestamp : null,
        scheduledAt: scheduledValue,
      });

      toast.success("Announcement published", {
        description: form.status === "Scheduled" ? `Scheduled for ${new Date(scheduledValue).toLocaleString()}.` : "The announcement is now live.",
      });

      saveTitleToHistory(title);
      setForm({
        title: "",
        message: "",
        type: "Weather Advisory",
        priority: "High",
        status: "Published",
        scheduledAt: "",
      });
      setAnnouncementFormOpen(false);
    } catch (error) {
      toast.error("Unable to save announcement.", {
        description: error?.message || "Please try again.",
      });
    }
  };

  return (
    <div className="space-y-6">
      <div className="grid gap-4 grid-cols-1 sm:grid-cols-2 lg:grid-cols-4">
        {stats.map((s) => {
          const IconComp = s.icon;
          return (
            <div key={s.label} className="flex items-center gap-3.5 rounded-xl border border-[#dfe7e1] bg-white p-4 shadow-[0_2px_8px_rgba(20,61,42,0.03)]">
              <div className={`grid h-12 w-12 shrink-0 place-items-center rounded-full ${s.bg} ${s.color}`}>
                <IconComp size={22} />
              </div>
              <div className="min-w-0">
                <div className="text-xl font-extrabold tracking-tight text-[#1e293b]">{s.value}</div>
                <div className="text-xs font-bold text-[#475569]">{s.label}</div>
                <div className="text-[10px] text-[#94a3b8]">{s.sub}</div>
              </div>
            </div>
          );
        })}
      </div>

      <section className="rounded-xl border border-[#dfe7e1] bg-white p-6 shadow-[0_4px_14px_rgba(20,61,42,0.03)]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#edf0ed] pb-5">
          <div className="flex flex-1 min-w-[220px] items-center gap-2 rounded-lg border border-[#dfe6e1] bg-white px-3.5 py-2 text-[#8b9690] shadow-sm">
            <Search size={16} className="text-[#64748b]" />
            <input
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full bg-transparent text-xs outline-none placeholder:text-[#94a3b8]"
              placeholder="Search announcements..."
            />
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="rounded-lg border border-[#dfe6e1] bg-white px-3 py-2 text-xs font-medium text-[#475569] shadow-sm outline-none">
              <option>All Status</option>
              <option>Published</option>
              <option>Scheduled</option>
              <option>Archived</option>
            </select>
            <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)} className="rounded-lg border border-[#dfe6e1] bg-white px-3 py-2 text-xs font-medium text-[#475569] shadow-sm outline-none">
              <option>All Types</option>
              <option>Weather Advisory</option>
              <option>Safety Reminder</option>
              <option>System Update</option>
              <option>Information</option>
              <option>Event</option>
            </select>
            <select value={priorityFilter} onChange={(e) => setPriorityFilter(e.target.value)} className="rounded-lg border border-[#dfe6e1] bg-white px-3 py-2 text-xs font-medium text-[#475569] shadow-sm outline-none">
              <option>All Priority</option>
              <option>High</option>
              <option>Medium</option>
              <option>Low</option>
            </select>
            <button className="flex items-center gap-2 rounded-lg border border-[#dfe6e1] bg-white px-3.5 py-2 text-xs font-semibold text-[#334155] shadow-sm hover:bg-slate-50 transition">
              <CalendarDays size={15} className="text-[#475569]" /> May 20, 2025 - May 27, 2025
            </button>
          </div>
        </div>

        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[#e5e9e6] pb-3 text-[0.7rem] font-extrabold uppercase tracking-wider text-[#64748b]">
                <th className="pb-3 pr-4 font-extrabold">Announcement</th>
                <th className="pb-3 pr-4 font-extrabold">Type</th>
                <th className="pb-3 pr-4 font-extrabold">Priority</th>
                <th className="pb-3 pr-4 font-extrabold">Status</th>
                <th className="pb-3 pr-4 font-extrabold">Published / Scheduled</th>
                <th className="pb-3 text-right font-extrabold">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#f0f3f1]">
              {filteredAnnouncements.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-sm text-[#64748b]">
                    No matching safety announcements found.
                  </td>
                </tr>
              ) : (
                filteredAnnouncements.map((row, idx) => {
                  const IconComponent = row.icon;
                  const TypeIconComponent = row.typeIcon;
                  const isMenuOpen = menuAnnouncementId === row.id;
                  return (
                    <tr key={row.id || idx} className="hover:bg-[#f8faf8] transition">
                      <td className="py-4 pr-4">
                        <div className="flex items-center gap-3 max-w-[420px]">
                          <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-full ${row.iconBg}`}>
                            <IconComponent size={18} />
                          </span>
                          <div>
                            <div className="font-bold text-[#1e293b]">{row.title}</div>
                            <div className="text-[11px] text-[#64748b] line-clamp-2 leading-relaxed">{row.plainDesc || row.desc}</div>
                          </div>
                        </div>
                      </td>
                      <td className="py-4 pr-4 whitespace-nowrap">
                        <div className="flex items-center gap-2 text-[#334155] font-medium">
                          <TypeIconComponent size={15} className="text-[#64748b]" />
                          <span>{row.type}</span>
                        </div>
                      </td>
                      <td className="py-4 pr-4 whitespace-nowrap">
                        <span data-priority={row.priority} className={`announcement-priority inline-block rounded-md px-2.5 py-1 text-[11px] font-bold ${row.priorityStyle}`}>
                          {row.priority}
                        </span>
                      </td>
                      <td className="py-4 pr-4 whitespace-nowrap">
                        <span data-status={row.status} className={`announcement-status inline-block rounded-md px-2.5 py-1 text-[11px] font-bold ${row.statusStyle}`}>
                          {row.status}
                        </span>
                      </td>
                      <td className="py-4 pr-4 whitespace-nowrap">
                        <div className="text-[#334155]">{row.date}</div>
                        <div className="text-[11px] text-[#64748b]">{row.time}</div>
                      </td>
                      <td className="py-4 text-right whitespace-nowrap">
                        <div className="relative flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            title="More options"
                            onClick={() => setMenuAnnouncementId(isMenuOpen ? null : row.id)}
                            className="grid h-8 w-8 place-items-center rounded-lg border border-[#e2e8f0] text-[#64748b] hover:bg-slate-50 transition"
                          >
                            <MoreVertical size={15} />
                          </button>

                          {isMenuOpen && (
                            <div className="absolute right-0 top-10 z-20 w-40 rounded-xl border border-[#dfe7e1] bg-white p-2 shadow-[0_14px_30px_rgba(15,23,42,0.12)]">
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedAnnouncement(row);
                                  setMenuAnnouncementId(null);
                                }}
                                className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-xs font-medium text-[#1f2937] hover:bg-[#edf6f0]"
                              >
                                <Eye size={14} className="text-[#176b3a]" /> View announcement
                              </button>
                              {row.status === "Archived" ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setAnnouncementToRestore(row);
                                    setMenuAnnouncementId(null);
                                  }}
                                  className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-xs font-medium text-[#1f2937] hover:bg-[#f8fafc]"
                                >
                                  <Archive size={14} /> Restore
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setAnnouncementToArchive(row);
                                    setMenuAnnouncementId(null);
                                  }}
                                  className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-xs font-medium text-[#1f2937] hover:bg-[#f8fafc]"
                                >
                                  <Archive size={14} /> Archive
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => {
                                  setAnnouncementToDelete(row);
                                  setMenuAnnouncementId(null);
                                }}
                                className="mt-1 flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-xs font-medium text-[#dc2626] hover:bg-[#fff1f2]"
                              >
                                <Trash2 size={14} /> Delete
                              </button>
                            </div>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-between gap-4 border-t border-[#edf0ed] pt-4 text-xs text-[#64748b]">
          <div>Showing 1 to {Math.min(filteredAnnouncements.length, 6)} of {displayAnnouncements.length} announcements</div>
          <div className="flex items-center gap-1.5">
            <button className="grid h-8 w-8 place-items-center rounded-lg border border-[#e2e8f0] bg-white text-[#64748b] hover:bg-slate-50 transition">&lt;</button>
            <button className="grid h-8 w-8 place-items-center rounded-lg bg-[#006b37] text-white font-bold shadow-sm">1</button>
            <button className="grid h-8 w-8 place-items-center rounded-lg border border-[#e2e8f0] bg-white text-[#64748b] hover:bg-slate-50 transition">2</button>
            <button className="grid h-8 w-8 place-items-center rounded-lg border border-[#e2e8f0] bg-white text-[#64748b] hover:bg-slate-50 transition">3</button>
            <button className="grid h-8 w-8 place-items-center rounded-lg border border-[#e2e8f0] bg-white text-[#64748b] hover:bg-slate-50 transition">&gt;</button>
          </div>
        </div>
      </section>

      {selectedAnnouncement && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-[#143a28]/35 px-4">
          <div className="w-full max-w-xl rounded-2xl border border-[#dfe7e1] bg-white p-6 shadow-[0_18px_45px_rgba(15,23,42,0.15)]">
            <div className="mb-5 flex items-center justify-between border-b border-[#edf0ed] pb-3">
              <div className="flex items-center gap-3">
                <div className={`announcement-type-icon grid h-11 w-11 place-items-center rounded-xl ${announcementTypeMeta[selectedAnnouncement.type]?.accent || "bg-[#f1f5f9] text-[#64748b]"}`}>
                  {(() => {
                    const Icon = announcementTypeMeta[selectedAnnouncement.type]?.icon || Megaphone;
                    return <Icon size={20} />;
                  })()}
                </div>
                <div>
                  <h3 className="text-lg font-extrabold text-[#111827]">{selectedAnnouncement.title}</h3>
                  <p className="text-xs text-[#64748b]">{selectedAnnouncement.type}</p>
                </div>
              </div>
              <button type="button" onClick={() => setSelectedAnnouncement(null)} className="grid h-8 w-8 place-items-center rounded-lg text-[#64748b] hover:bg-slate-100 transition">
                <X size={18} />
              </button>
            </div>

            <div className="space-y-4 text-sm text-[#334155]">
              <div className="rounded-xl border border-[#dfe7e1] bg-[#f8fafc] p-3">
                <div className="text-[11px] font-bold uppercase tracking-[0.08em] text-[#64748b]">Announcement</div>
                <div
                  className="mt-2 whitespace-pre-wrap leading-6 text-[#1f2937] rich-text-content"
                  dangerouslySetInnerHTML={{ __html: selectedAnnouncement.desc || "" }}
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="rounded-xl border border-[#dfe7e1] p-3">
                  <div className="text-[11px] font-bold uppercase tracking-[0.08em] text-[#64748b]">Priority</div>
                  <div data-priority={selectedAnnouncement.priority} className="announcement-priority mt-2 inline-block rounded-md px-2.5 py-1 text-[11px] font-bold">{selectedAnnouncement.priority}</div>
                </div>
                <div className="rounded-xl border border-[#dfe7e1] p-3">
                  <div className="text-[11px] font-bold uppercase tracking-[0.08em] text-[#64748b]">Status</div>
                  <div data-status={selectedAnnouncement.status} className="announcement-status mt-2 inline-block rounded-md px-2.5 py-1 text-[11px] font-bold">{selectedAnnouncement.status}</div>
                </div>
                <div className="rounded-xl border border-[#dfe7e1] p-3">
                  <div className="text-[11px] font-bold uppercase tracking-[0.08em] text-[#64748b]">Published</div>
                  <div className="mt-2 text-[#1f2937]">{selectedAnnouncement.date} · {selectedAnnouncement.time}</div>
                </div>
                <div className="rounded-xl border border-[#dfe7e1] p-3">
                  <div className="text-[11px] font-bold uppercase tracking-[0.08em] text-[#64748b]">Type</div>
                  <div className="mt-2 text-[#1f2937]">{selectedAnnouncement.type}</div>
                </div>
              </div>
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <button type="button" onClick={() => setSelectedAnnouncement(null)} className="rounded-lg border border-[#dfe7e1] bg-white px-4 py-2.5 text-xs font-bold text-[#334155] hover:bg-slate-50 transition">
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {announcementToArchive && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-[#143a28]/35 px-4">
          <div className="w-full max-w-md rounded-2xl border border-[#dfe7e1] bg-white p-6 shadow-[0_18px_45px_rgba(15,23,42,0.15)]">
            <div className="flex items-center gap-3">
              <div className="grid h-12 w-12 place-items-center rounded-xl bg-[#f0fdf4] text-[#15803d]">
                <Archive size={20} />
              </div>
              <div>
                <h3 className="text-lg font-extrabold text-[#111827]">Archive announcement?</h3>
                <p className="text-xs text-[#64748b]">This will move it to the archived status.</p>
              </div>
            </div>

            <div className="mt-5 rounded-xl border border-[#dcefe0] bg-[#f7fff9] p-3 text-sm text-[#334155]">
              <div className="font-bold text-[#111827]">{announcementToArchive.title}</div>
              <div className="mt-1 text-xs text-[#64748b]">It will remain in Firebase but will no longer be active.</div>
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <button type="button" onClick={() => setAnnouncementToArchive(null)} className="rounded-lg border border-[#dfe7e1] bg-white px-4 py-2.5 text-xs font-bold text-[#334155] hover:bg-slate-50 transition">
                Cancel
              </button>
              <button type="button" onClick={() => handleArchiveAnnouncement(announcementToArchive)} className="rounded-lg bg-[#15803d] px-4 py-2.5 text-xs font-bold text-white hover:bg-[#166534] transition">
                Yes, archive
              </button>
            </div>
          </div>
        </div>
      )}

      {announcementToRestore && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-[#143a28]/35 px-4">
          <div className="w-full max-w-md rounded-2xl border border-[#dfe7e1] bg-white p-6 shadow-[0_18px_45px_rgba(15,23,42,0.15)]">
            <div className="flex items-center gap-3">
              <div className="grid h-12 w-12 place-items-center rounded-xl bg-[#ecfdf5] text-[#15803d]">
                <Archive size={20} />
              </div>
              <div>
                <h3 className="text-lg font-extrabold text-[#111827]">Restore announcement?</h3>
                <p className="text-xs text-[#64748b]">This will make it active again for residents.</p>
              </div>
            </div>

            <div className="mt-5 rounded-xl border border-[#d7f5df] bg-[#f5fff7] p-3 text-sm text-[#334155]">
              <div className="font-bold text-[#111827]">{announcementToRestore.title}</div>
              <div className="mt-1 text-xs text-[#64748b]">It will become visible in the resident-facing app again.</div>
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <button type="button" onClick={() => setAnnouncementToRestore(null)} className="rounded-lg border border-[#dfe7e1] bg-white px-4 py-2.5 text-xs font-bold text-[#334155] hover:bg-slate-50 transition">
                Cancel
              </button>
              <button type="button" onClick={() => handleRestoreAnnouncement(announcementToRestore)} className="rounded-lg bg-[#15803d] px-4 py-2.5 text-xs font-bold text-white hover:bg-[#166534] transition">
                Yes, restore
              </button>
            </div>
          </div>
        </div>
      )}

      {announcementToDelete && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-[#143a28]/35 px-4">
          <div className="w-full max-w-md rounded-2xl border border-[#dfe7e1] bg-white p-6 shadow-[0_18px_45px_rgba(15,23,42,0.15)]">
            <div className="flex items-center gap-3">
              <div className="grid h-12 w-12 place-items-center rounded-xl bg-[#fff1f2] text-[#dc2626]">
                <Trash2 size={20} />
              </div>
              <div>
                <h3 className="text-lg font-extrabold text-[#111827]">Delete announcement?</h3>
                <p className="text-xs text-[#64748b]">This will hide it from the app only.</p>
              </div>
            </div>

            <div className="mt-5 rounded-xl border border-[#f3dada] bg-[#fff7f7] p-3 text-sm text-[#334155]">
              <div className="font-bold text-[#111827]">{announcementToDelete.title}</div>
              <div className="mt-1 text-xs text-[#64748b]">Original Firebase record remains unchanged.</div>
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <button type="button" onClick={() => setAnnouncementToDelete(null)} className="rounded-lg border border-[#dfe7e1] bg-white px-4 py-2.5 text-xs font-bold text-[#334155] hover:bg-slate-50 transition">
                Cancel
              </button>
              <button type="button" onClick={() => handleSoftDelete(announcementToDelete.id)} className="rounded-lg bg-[#dc2626] px-4 py-2.5 text-xs font-bold text-white hover:bg-[#b91c1c] transition">
                Yes, delete
              </button>
            </div>
          </div>
        </div>
      )}

      {announcementFormOpen && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-[#143a28]/35 px-4">
          <div className="w-full max-w-2xl rounded-2xl border border-[#dfe7e1] bg-white p-6 shadow-[0_18px_45px_rgba(15,23,42,0.15)]">
            <div className="mb-5 flex items-center justify-between border-b border-[#edf0ed] pb-3">
              <div className="flex items-center gap-3">
                <div className={`announcement-type-icon grid h-11 w-11 place-items-center rounded-xl ${selectedAnnouncementType.accent}`}>
                  <SelectedAnnouncementIcon size={20} />
                </div>
                <div>
                  <h3 className="text-lg font-extrabold text-[#111827]">New Announcement</h3>
                  <p className="text-xs text-[#64748b]">Publish now or schedule for later.</p>
                </div>
              </div>
              <button type="button" onClick={() => setAnnouncementFormOpen(false)} className="grid h-8 w-8 place-items-center rounded-lg text-[#64748b] hover:bg-slate-100 transition">
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label className="mb-1.5 block text-xs font-bold text-[#334155] flex items-center gap-2">
                  <Megaphone size={14} className="text-[#006b37]" />
                  Announcement
                </label>

                <div className="mb-2 flex flex-wrap items-center gap-2 rounded-xl border border-[#dfe6e1] bg-[#f8fafc] p-2">
                  <button type="button" onMouseDown={(event) => { event.preventDefault(); saveEditorSelection(); }} onClick={() => applyMessageCommand("bold")} className="grid h-8 w-8 place-items-center rounded-lg border border-[#dfe6e1] bg-white text-sm font-bold text-[#1e293b] hover:bg-slate-50">B</button>
                  <button type="button" onMouseDown={(event) => { event.preventDefault(); saveEditorSelection(); }} onClick={() => applyMessageCommand("italic")} className="grid h-8 w-8 place-items-center rounded-lg border border-[#dfe6e1] bg-white text-sm italic text-[#1e293b] hover:bg-slate-50">I</button>
                  <button type="button" onMouseDown={(event) => { event.preventDefault(); saveEditorSelection(); }} onClick={() => applyMessageCommand("insertUnorderedList")} className="grid h-8 w-8 place-items-center rounded-lg border border-[#dfe6e1] bg-white text-base text-[#1e293b] hover:bg-slate-50">•</button>
                  <button type="button" onMouseDown={(event) => { event.preventDefault(); saveEditorSelection(); }} onClick={() => applyMessageCommand("insertOrderedList")} className="grid h-8 w-8 place-items-center rounded-lg border border-[#dfe6e1] bg-white text-base text-[#1e293b] hover:bg-slate-50">1.</button>
                </div>

                <div
                  ref={messageEditorRef}
                  contentEditable
                  suppressContentEditableWarning
                  onInput={(event) => {
                    const html = event.currentTarget?.innerHTML ?? "";
                    setForm((prev) => ({ ...prev, message: html }));
                  }}
                  onKeyDown={handleEditorKeyDown}
                  onPaste={handleAnnouncementMessagePaste}
                  className="min-h-[180px] w-full rounded-xl border border-[#dfe6e1] bg-white px-3 py-2.5 text-sm text-[#1e293b] outline-none focus:border-[#006b37]"
                  style={{ resize: "vertical", whiteSpace: "pre-wrap", overflowWrap: "break-word", listStylePosition: "inside", paddingLeft: "0.75rem" }}
                  data-placeholder="Write the announcement message..."
                />
              </div>

              <div className="grid gap-4 md:grid-cols-2">
                <label className="text-xs font-bold text-[#334155] relative">
                  Title
                  <div className="relative mt-1.5">
                    <input
                      value={form.title}
                      onFocus={() => setTitleSuggestionsOpen(true)}
                      onBlur={() => {
                        window.setTimeout(() => setTitleSuggestionsOpen(false), 120);
                        saveTitleToHistory(form.title);
                      }}
                      onChange={(event) => {
                        setForm((prev) => ({ ...prev, title: event.target.value }));
                        setTitleSuggestionsOpen(true);
                      }}
                      className="w-full rounded-xl border border-[#dfe6e1] bg-white px-3 py-2.5 text-sm text-[#1e293b] outline-none focus:border-[#006b37]"
                      placeholder="Heavy Rainfall Advisory"
                    />

                    {titleSuggestionsOpen && typeTitleSuggestions.length > 0 && (
                      <div className="absolute left-0 right-0 top-[calc(100%+8px)] z-20 rounded-xl border border-[#dfe7e1] bg-white p-2 shadow-[0_12px_30px_rgba(15,23,42,0.12)]">
                        {typeTitleSuggestions.map((suggestion) => (
                          <div
                            key={suggestion}
                            className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[#334155] hover:bg-[#f8fafc]"
                          >
                            <button
                              type="button"
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={() => {
                                setForm((prev) => ({ ...prev, title: suggestion }));
                                saveTitleToHistory(suggestion);
                                setTitleSuggestionsOpen(false);
                              }}
                              className="flex flex-1 items-center gap-2 text-left"
                            >
                              <span className={`announcement-type-icon grid h-7 w-7 place-items-center rounded-md ${selectedAnnouncementType.accent}`}>
                                <SelectedAnnouncementIcon size={14} />
                              </span>
                              <span className="font-medium">{suggestion}</span>
                            </button>
                            <button
                              type="button"
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={() => removeTitleFromHistory(suggestion)}
                              className="grid h-6 w-6 place-items-center rounded-md text-[#64748b] hover:bg-slate-100"
                              aria-label={`Remove ${suggestion}`}
                            >
                              <X size={12} />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </label>

                <label className="text-xs font-bold text-[#334155]">
                  Type
                  <div className="mt-1.5 flex items-center gap-2 rounded-xl border border-[#dfe6e1] bg-white px-3 py-2.5 text-sm text-[#1e293b] outline-none focus-within:border-[#006b37]">
                    <div className={`announcement-type-icon grid h-8 w-8 place-items-center rounded-lg ${selectedAnnouncementType.accent}`}>
                      <SelectedAnnouncementIcon size={16} />
                    </div>
                    <select
                      value={form.type}
                      onChange={(event) => handleTypeChange(event.target.value)}
                      className="w-full bg-transparent text-sm font-medium text-[#1e293b] outline-none"
                    >
                      <option>Weather Advisory</option>
                      <option>Safety Reminder</option>
                      <option>System Update</option>
                      <option>Information</option>
                      <option>Event</option>
                    </select>
                  </div>
                </label>
              </div>

              <div className="grid gap-4 md:grid-cols-3">
                <label className="text-xs font-bold text-[#334155]">
                  Priority
                  <select
                    value={form.priority}
                    onChange={(event) => setForm((prev) => ({ ...prev, priority: event.target.value }))}
                    className="mt-1.5 w-full rounded-xl border border-[#dfe6e1] bg-white px-3 py-2.5 text-sm text-[#1e293b] outline-none focus:border-[#006b37]"
                  >
                    <option>High</option>
                    <option>Medium</option>
                    <option>Low</option>
                  </select>
                </label>

                <label className="text-xs font-bold text-[#334155]">
                  Status
                  <select
                    value={form.status}
                    onChange={(event) => setForm((prev) => ({ ...prev, status: event.target.value }))}
                    className="mt-1.5 w-full rounded-xl border border-[#dfe6e1] bg-white px-3 py-2.5 text-sm text-[#1e293b] outline-none focus:border-[#006b37]"
                  >
                    <option>Published</option>
                    <option>Scheduled</option>
                  </select>
                </label>

                <label className="text-xs font-bold text-[#334155]">
                  Schedule
                  <input
                    type="datetime-local"
                    value={form.scheduledAt}
                    onChange={(event) => setForm((prev) => ({ ...prev, scheduledAt: event.target.value }))}
                    disabled={form.status !== "Scheduled"}
                    className="mt-1.5 w-full rounded-xl border border-[#dfe6e1] bg-white px-3 py-2.5 text-sm text-[#1e293b] outline-none focus:border-[#006b37] disabled:cursor-not-allowed disabled:bg-slate-50"
                  />
                </label>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setAnnouncementFormOpen(false)} className="rounded-lg border border-[#dfe7e1] bg-white px-4 py-2.5 text-xs font-bold text-[#334155] hover:bg-slate-50 transition">
                  Cancel
                </button>
                <button type="submit" className="rounded-lg bg-[#006b37] px-4 py-2.5 text-xs font-bold text-white hover:bg-[#00522a] transition">
                  {form.status === "Scheduled" ? "Save Schedule" : "Publish Now"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

function RefinedSafetyAnnouncementsPage({ announcementFormOpen, setAnnouncementFormOpen }) {
  const emptyForm = { title: "", message: "", type: "Information", priority: "Medium", status: "Published", scheduledAt: "" };
  const [announcements, setAnnouncements] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [searchTerm, setSearchTerm] = useState("");
  const [statusFilter, setStatusFilter] = useState("All");
  const [currentPage, setCurrentPage] = useState(1);
  const [form, setForm] = useState(emptyForm);
  const [editingId, setEditingId] = useState(null);
  const [saving, setSaving] = useState(false);
  const announcementEditorRef = useRef(null);
  const pageSize = 6;

  const plainText = useCallback((value = "") => value
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>|<\/div>|<\/li>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim(), []);

  useEffect(() => {
    if (!firebaseDatabase) {
      setLoading(false);
      setLoadError("Firebase is not configured.");
      return undefined;
    }
    return onValue(dbRef(firebaseDatabase, "announcements"), (snapshot) => {
      const value = snapshot.val() ?? {};
      const now = Date.now();
      setAnnouncements(Object.entries(value).map(([id, item]) => {
        const scheduledAt = item?.scheduledAt ? Number(item.scheduledAt) : null;
        const rawStatus = item?.status || "Published";
        const status = rawStatus === "Archived" ? "Archived" : rawStatus === "Scheduled" || (scheduledAt && scheduledAt > now) ? "Scheduled" : "Published";
        return {
          id,
          title: item?.title?.trim() || "Untitled announcement",
          message: item?.description || item?.message || "",
          preview: plainText(item?.description || item?.message || "No message provided."),
          type: item?.type || "Information",
          priority: item?.priority || "Medium",
          status,
          scheduledAt,
          publishedAt: item?.publishedAt ? Number(item.publishedAt) : null,
          createdAt: Number(item?.createdAt || 0),
        };
      }).sort((a, b) => b.createdAt - a.createdAt));
      setLoading(false);
      setLoadError("");
    }, (error) => {
      setLoading(false);
      setLoadError(error?.message || "Unable to load announcements.");
    });
  }, [plainText]);

  const filteredAnnouncements = useMemo(() => announcements.filter((announcement) => {
    const query = searchTerm.trim().toLowerCase();
    const matchesSearch = !query || [announcement.title, announcement.preview].some((value) => value.toLowerCase().includes(query));
    return matchesSearch && (statusFilter === "All" || announcement.status === statusFilter);
  }), [announcements, searchTerm, statusFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredAnnouncements.length / pageSize));
  const safePage = Math.min(currentPage, totalPages);
  const pageAnnouncements = filteredAnnouncements.slice((safePage - 1) * pageSize, safePage * pageSize);
  const firstShown = filteredAnnouncements.length ? ((safePage - 1) * pageSize) + 1 : 0;
  const lastShown = Math.min(safePage * pageSize, filteredAnnouncements.length);

  useEffect(() => setCurrentPage(1), [searchTerm, statusFilter]);

  const toLocalInput = (timestamp) => {
    if (!timestamp) return "";
    const date = new Date(timestamp);
    const local = new Date(date.getTime() - (date.getTimezoneOffset() * 60000));
    return local.toISOString().slice(0, 16);
  };

  const closeForm = () => {
    setAnnouncementFormOpen(false);
    setEditingId(null);
    setForm(emptyForm);
  };

  const openView = (announcement) => {
    setEditingId(announcement.id);
    setForm({
      title: announcement.title,
      message: plainText(announcement.message),
      type: announcement.type,
      priority: announcement.priority,
      status: announcement.status === "Scheduled" ? "Scheduled" : "Published",
      scheduledAt: toLocalInput(announcement.scheduledAt),
    });
    setAnnouncementFormOpen(true);
  };

  useEffect(() => {
    if (announcementFormOpen && !editingId) {
      setForm(emptyForm);
      window.requestAnimationFrame(() => {
        if (announcementEditorRef.current) announcementEditorRef.current.innerHTML = "";
      });
    }
  }, [announcementFormOpen, editingId]);

  const applyAnnouncementFormat = (command) => {
    const editor = announcementEditorRef.current;
    if (!editor) return;
    editor.focus();
    document.execCommand(command, false, null);
    setForm((current) => ({ ...current, message: editor.innerHTML }));
  };

  const saveAnnouncement = async (event) => {
    event.preventDefault();
    if (editingId) {
      closeForm();
      return;
    }
    const title = form.title.trim();
    const message = form.message.trim();
    if (!title || !message) {
      toast.error("Announcement title and message are required.");
      return;
    }
    const scheduledAt = form.status === "Scheduled" ? new Date(form.scheduledAt).getTime() : null;
    if (form.status === "Scheduled" && (!form.scheduledAt || !Number.isFinite(scheduledAt))) {
      toast.error("Select a valid schedule date and time.");
      return;
    }
    if (!firebaseDatabase) return;

    setSaving(true);
    try {
      const now = Date.now();
      const payload = {
        title,
        description: message,
        type: form.type,
        priority: form.priority,
        status: form.status,
        scheduledAt,
        publishedAt: form.status === "Published" ? now : null,
      };
      if (editingId) {
        await update(dbRef(firebaseDatabase, `announcements/${editingId}`), payload);
        toast.success("Announcement updated");
      } else {
        await set(push(dbRef(firebaseDatabase, "announcements")), { ...payload, createdAt: now });
        toast.success(form.status === "Scheduled" ? "Announcement scheduled" : "Announcement published");
      }
      closeForm();
    } catch (error) {
      toast.error("Unable to save announcement", { description: error?.message || "Please try again." });
    } finally {
      setSaving(false);
    }
  };

  const changeArchiveState = async (announcement) => {
    const restoring = announcement.status === "Archived";
    const confirmed = window.confirm(restoring ? `Restore “${announcement.title}”?` : `Archive “${announcement.title}”? Residents will no longer see it as active.`);
    if (!confirmed || !firebaseDatabase) return;
    try {
      const nextStatus = restoring && announcement.scheduledAt && announcement.scheduledAt > Date.now() ? "Scheduled" : restoring ? "Published" : "Archived";
      await update(dbRef(firebaseDatabase, `announcements/${announcement.id}`), {
        status: nextStatus,
        archivedAt: restoring ? null : Date.now(),
        publishedAt: nextStatus === "Published" ? (announcement.publishedAt || Date.now()) : announcement.publishedAt,
      });
      toast.success(restoring ? "Announcement restored" : "Announcement archived");
      if (editingId === announcement.id) closeForm();
    } catch (error) {
      toast.error("Unable to update announcement", { description: error?.message || "Please try again." });
    }
  };

  const statusClasses = (status) => status === "Published"
    ? "border-[#b9dfc7] bg-[#eff8f2] text-[#166534]"
    : status === "Scheduled"
      ? "border-[#cddbd1] bg-[#f4f7f5] text-[#315c40]"
      : "border-[#d8dde0] bg-[#f6f7f7] text-[#59636a]";

  const announcementDate = (announcement) => {
    const timestamp = announcement.status === "Scheduled" ? announcement.scheduledAt : announcement.publishedAt || announcement.createdAt;
    if (!timestamp) return { label: announcement.status === "Scheduled" ? "Scheduled" : "Published", value: "Date unavailable" };
    return {
      label: announcement.status === "Scheduled" ? "Scheduled" : announcement.status === "Archived" ? "Originally published" : "Published",
      value: new Date(timestamp).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }),
    };
  };

  return (
    <div className="safety-announcements-page space-y-6">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        {[
          ["Published", announcements.filter((item) => item.status === "Published").length, "Visible to residents", Send],
          ["Scheduled", announcements.filter((item) => item.status === "Scheduled").length, "Set to publish later", Clock],
        ].map(([label, value, description, Icon]) => (
          <div key={label} className="flex min-h-[104px] items-center gap-4 rounded-xl border border-[#dfe7e1] bg-white p-5 shadow-[0_2px_8px_rgba(20,61,42,0.03)]">
            <span className="grid h-11 w-11 shrink-0 place-items-center rounded-lg bg-[#edf6f0] text-[#176b3a]"><Icon size={21} /></span>
            <div><p className="text-2xl font-bold tracking-tight text-[#17211b]">{value}</p><p className="text-sm font-semibold text-[#34433a]">{label}</p><p className="mt-0.5 text-xs text-[#718078]">{description}</p></div>
          </div>
        ))}
      </div>

      <section className="rounded-xl border border-[#dfe7e1] bg-white p-4 shadow-[0_4px_14px_rgba(20,61,42,0.03)] sm:p-6">
        <div className="mb-5"><h2 className="text-lg font-bold text-[#17211b]">Announcements</h2><p className="mt-1 text-xs text-[#718078]">{announcements.length} {announcements.length === 1 ? "announcement" : "announcements"}</p></div>
        <div className="flex flex-wrap gap-3 border-b border-[#edf0ed] pb-5">
          <label className="flex min-w-[220px] flex-1 items-center gap-2 rounded-lg border border-[#dfe6e1] px-3.5 py-2 text-[#64748b] shadow-sm"><Search size={16} /><input value={searchTerm} onChange={(event) => setSearchTerm(event.target.value)} placeholder="Search announcements" aria-label="Search announcements" className="w-full bg-transparent text-xs text-[#334155] outline-none placeholder:text-[#94a3b8]" /></label>
          <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)} aria-label="Filter announcements by status" className="rounded-lg border border-[#dfe6e1] bg-white px-3 py-2 text-xs font-medium text-[#475569] shadow-sm outline-none"><option value="All">All statuses</option><option>Published</option><option>Scheduled</option><option>Archived</option></select>
        </div>

        {loading ? <div className="py-12 text-center text-sm text-[#718078]">Loading announcements…</div> : loadError ? <div className="my-5 rounded-xl border border-[#fecaca] bg-[#fef2f2] p-4 text-sm text-[#991b1b]">{loadError}</div> : !pageAnnouncements.length ? <div className="py-12 text-center"><Megaphone size={24} className="mx-auto text-[#87a091]" /><p className="mt-3 text-sm font-semibold text-[#34433a]">No announcements found</p><p className="mt-1 text-xs text-[#718078]">Create an announcement or adjust the current filters.</p></div> : (
          <div className="divide-y divide-[#edf0ed]">
            {pageAnnouncements.map((announcement) => {
              const date = announcementDate(announcement);
              return <article key={announcement.id} className="grid gap-4 py-5 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:items-center">
                <div className="flex min-w-0 gap-3"><span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-[#edf6f0] text-[#176b3a]"><Megaphone size={18} /></span><div className="min-w-0"><h3 className="font-bold text-[#1e293b]">{announcement.title}</h3><p className="mt-1 line-clamp-2 max-w-2xl text-xs leading-5 text-[#64748b]">{announcement.preview || "No message provided."}</p></div></div>
                <div className="sm:min-w-[170px]"><span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold ${statusClasses(announcement.status)}`}><span className="h-1.5 w-1.5 rounded-full bg-current" />{announcement.status}</span><p className="mt-2 text-[10px] font-semibold uppercase tracking-wide text-[#8a9690]">{date.label}</p><p className="mt-0.5 text-xs text-[#526057]">{date.value}</p></div>
                <button onClick={() => openView(announcement)} className="justify-self-start rounded-lg border border-[#bdd4c5] px-3 py-2 text-xs font-semibold text-[#176b3a] transition hover:bg-[#edf6f0] sm:justify-self-end">View Announcement</button>
              </article>;
            })}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-4 border-t border-[#edf0ed] pt-4 text-xs text-[#64748b]">
          <p>Showing {firstShown} to {lastShown} of {filteredAnnouncements.length} announcements</p>
          <div className="flex gap-1.5"><button disabled={safePage === 1} onClick={() => setCurrentPage((page) => Math.max(1, page - 1))} aria-label="Previous page" className="grid h-8 w-8 place-items-center rounded-lg border border-[#e2e8f0] disabled:opacity-40">&lt;</button>{Array.from({ length: totalPages }, (_, index) => index + 1).map((page) => <button key={page} onClick={() => setCurrentPage(page)} className={`grid h-8 w-8 place-items-center rounded-lg font-semibold ${page === safePage ? "bg-[#176b3a] text-white" : "border border-[#e2e8f0] bg-white"}`}>{page}</button>)}<button disabled={safePage === totalPages} onClick={() => setCurrentPage((page) => Math.min(totalPages, page + 1))} aria-label="Next page" className="grid h-8 w-8 place-items-center rounded-lg border border-[#e2e8f0] disabled:opacity-40">&gt;</button></div>
        </div>
      </section>

      {announcementFormOpen && <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0f1f17]/45 p-4" onMouseDown={(event) => event.target === event.currentTarget && closeForm()}>
        <div role="dialog" aria-modal="true" aria-labelledby="announcement-form-title" className="max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-2xl border border-[#dfe7e1] bg-white shadow-2xl">
          <header className="sticky top-0 z-10 flex items-start justify-between border-b border-[#e8eeea] bg-white px-5 py-4 sm:px-6"><div><p className="text-xs font-semibold uppercase tracking-wide text-[#176b3a]">Safety announcement</p><h2 id="announcement-form-title" className="mt-1 text-xl font-bold text-[#17211b]">{editingId ? "Announcement details" : "New announcement"}</h2></div><button type="button" onClick={closeForm} aria-label="Close announcement form" className="grid h-9 w-9 place-items-center rounded-lg text-[#64748b] hover:bg-[#f1f5f2]"><X size={19} /></button></header>
          <form onSubmit={saveAnnouncement} data-read-only={editingId ? "true" : "false"} className="announcement-form space-y-5 p-5 sm:p-6">
            <label className="block text-sm font-semibold text-[#34433a]">Announcement Title <span className="text-[#b42318]">*</span><input value={form.title} onChange={(event) => setForm((current) => ({ ...current, title: event.target.value }))} required disabled={Boolean(editingId)} className="mt-2 w-full rounded-xl border border-[#d9e1dc] px-3.5 py-3 text-sm font-normal outline-none focus:border-[#176b3a] focus:ring-2 focus:ring-[#176b3a]/10 disabled:bg-[#f8faf9] disabled:text-[#34433a]" placeholder="Enter a clear announcement title" /></label>
            {editingId ? <div><p className="text-sm font-semibold text-[#34433a]">Message</p><div className="rich-text-content mt-2 min-h-[120px] rounded-xl border border-[#d9e1dc] bg-[#f8faf9] px-3.5 py-3 text-sm leading-6 text-[#34433a]" dangerouslySetInnerHTML={{ __html: form.message || "No message provided." }} /></div> : <div><p className="text-sm font-semibold text-[#34433a]">Message <span className="text-[#b42318]">*</span></p><div className="mt-2 flex gap-2 rounded-t-xl border border-b-0 border-[#d9e1dc] bg-[#f8faf9] p-2"><button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => applyAnnouncementFormat("bold")} aria-label="Bold" className="grid h-8 w-8 place-items-center rounded-lg border border-[#d9e1dc] bg-white text-sm font-bold text-[#34433a] hover:bg-[#edf6f0]">B</button><button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => applyAnnouncementFormat("italic")} aria-label="Italic" className="grid h-8 w-8 place-items-center rounded-lg border border-[#d9e1dc] bg-white text-sm italic text-[#34433a] hover:bg-[#edf6f0]">I</button><button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => applyAnnouncementFormat("insertUnorderedList")} aria-label="Bullet list" className="grid h-8 w-8 place-items-center rounded-lg border border-[#d9e1dc] bg-white text-base text-[#34433a] hover:bg-[#edf6f0]">•</button><button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => applyAnnouncementFormat("insertOrderedList")} aria-label="Numbered list" className="grid h-8 w-8 place-items-center rounded-lg border border-[#d9e1dc] bg-white text-sm text-[#34433a] hover:bg-[#edf6f0]">1.</button></div><div ref={announcementEditorRef} contentEditable suppressContentEditableWarning onInput={(event) => setForm((current) => ({ ...current, message: event.currentTarget.innerHTML }))} className="min-h-[180px] rounded-b-xl border border-[#d9e1dc] px-3.5 py-3 text-sm leading-6 text-[#26332b] outline-none focus:border-[#176b3a] focus:ring-2 focus:ring-[#176b3a]/10" data-placeholder="Write the safety information residents need to know" /></div>}
            <div className="grid gap-4 sm:grid-cols-2"><label className="text-sm font-semibold text-[#34433a]">Announcement Type <span className="text-xs font-normal text-[#8a9690]">(optional)</span><select value={form.type} disabled={Boolean(editingId)} onChange={(event) => setForm((current) => ({ ...current, type: event.target.value }))} className="mt-2 w-full rounded-xl border border-[#d9e1dc] bg-white px-3.5 py-3 text-sm font-normal outline-none focus:border-[#176b3a] disabled:bg-[#f8faf9]"><option>Weather Advisory</option><option>Safety Reminder</option><option>System Update</option><option>Information</option><option>Event</option></select></label><label className="text-sm font-semibold text-[#34433a]">Priority <span className="text-xs font-normal text-[#8a9690]">(optional)</span><select value={form.priority} disabled={Boolean(editingId)} onChange={(event) => setForm((current) => ({ ...current, priority: event.target.value }))} className="mt-2 w-full rounded-xl border border-[#d9e1dc] bg-white px-3.5 py-3 text-sm font-normal outline-none focus:border-[#176b3a] disabled:bg-[#f8faf9]"><option>High</option><option>Medium</option><option>Low</option></select></label></div>
            {!editingId && <fieldset><legend className="text-sm font-semibold text-[#34433a]">Publish Options</legend><div className="mt-2 grid grid-cols-2 gap-2">{["Published", "Scheduled"].map((status) => <button key={status} type="button" onClick={() => setForm((current) => ({ ...current, status }))} className={`rounded-xl border px-4 py-3 text-sm font-semibold ${form.status === status ? "border-[#176b3a] bg-[#edf6f0] text-[#176b3a] ring-1 ring-[#176b3a]" : "border-[#d9e1dc] text-[#59665e]"}`}>{status === "Published" ? "Publish Now" : "Schedule"}</button>)}</div></fieldset>}
            {!editingId && form.status === "Scheduled" && <label className="block text-sm font-semibold text-[#34433a]">Schedule date and time <input type="datetime-local" value={form.scheduledAt} onChange={(event) => setForm((current) => ({ ...current, scheduledAt: event.target.value }))} required className="mt-2 w-full rounded-xl border border-[#d9e1dc] px-3.5 py-3 text-sm font-normal outline-none focus:border-[#176b3a]" /></label>}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#e8eeea] pt-5"><div>{editingId && <button type="button" onClick={() => changeArchiveState(announcements.find((item) => item.id === editingId))} className="rounded-lg border border-[#d9e1dc] px-4 py-2.5 text-sm font-semibold text-[#59636a] hover:bg-[#f6f7f7]">{announcements.find((item) => item.id === editingId)?.status === "Archived" ? "Restore" : "Archive"}</button>}</div><div className="flex gap-3"><button type="button" onClick={closeForm} className="rounded-lg border border-[#d9e1dc] px-4 py-2.5 text-sm font-semibold text-[#526057] hover:bg-[#f7f9f8]">Cancel</button><button type="submit" disabled={saving} className="rounded-lg bg-[#176b3a] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#11542d] disabled:opacity-60">{saving ? "Saving…" : editingId ? "Save Changes" : form.status === "Scheduled" ? "Schedule Announcement" : "Publish Announcement"}</button></div></div>
          </form>
        </div>
      </div>}
    </div>
  );
}

function DataPage({ kind }) {
  const config = kind === "incidents" ? { stats: [["Total Reports", "18", "blue"], ["Pending", "6", "amber"], ["In Progress", "9", "blue"], ["Resolved", "12", "green"]], rows: incidentRows, headers: ["Report ID", "Incident Type", "Location", "Reported By", "Date & Time", "Status", "Actions"] } : { stats: [["Total Announcements", "12", "green"], ["Published", "5", "blue"], ["Scheduled", "3", "amber"], ["Archived", "4", "purple"]], rows: announcementRows, headers: ["Announcement", "Type", "Priority", "Status", "Published / Scheduled", "Actions"] };
  return <div className="space-y-5"><div className="grid gap-4 sm:grid-cols-2 md:grid-cols-4">{config.stats.map(([label, value, tone]) => <MetricCard key={label} icon={tone === "red" ? AlertTriangle : tone === "amber" ? AlertTriangle : tone === "blue" ? Info : tone === "purple" ? ClipboardList : ShieldCheck} tone={tone} label={label} value={value} sub={kind === "incidents" ? "Community records" : "All time"} />)}</div><section className="rounded-xl border border-[#e4e8e5] bg-white p-4"><div className="flex flex-wrap items-center justify-between gap-3"><div className="flex flex-1 items-center gap-2 rounded-lg border border-[#dfe6e1] px-3 py-2 text-[#8b9690]"><Search size={15} /><input className="w-full bg-transparent text-xs outline-none placeholder:text-[#aab2ad]" placeholder={`Search ${kind}...`} /></div><div className="flex gap-2"><select className="rounded-lg border border-[#dfe6e1] bg-white px-3 py-2 text-[0.62rem] text-[#66766d]"><option>All Status</option><option>Pending</option><option>Resolved</option></select><button className="flex items-center gap-2 rounded-lg bg-[#087442] px-3 py-2 text-[0.62rem] font-bold text-white"><CalendarDays size={13} /> Date range</button></div></div><div className="mt-5 overflow-x-auto"><div className="grid min-w-[760px] gap-3 border-b border-[#e5e9e6] px-4 py-3 text-[0.58rem] font-extrabold uppercase tracking-[0.08em] text-[#7c8881] grid-cols-[1.1fr_1.25fr_1fr_1fr_1.25fr_0.8fr_0.4fr]">{config.headers.map((header) => <span key={header}>{header}</span>)}</div>{config.rows.map((row) => <div key={row[0]} className="grid min-w-[760px] items-center gap-3 border-b border-[#f0f2f0] px-4 py-3 text-[0.63rem] text-[#5f6e65] grid-cols-[1.1fr_1.25fr_1fr_1fr_1.25fr_0.8fr_0.4fr]"><span className="font-extrabold text-[#3a4d42]">{row[0]}</span><span>{row[1]}</span><span>{row[2]}</span><span className={`font-bold ${row[3] === "CRITICAL" || row[3] === "High" ? "text-[#d84955]" : row[3] === "WARNING" || row[3] === "Medium" ? "text-[#bd7b0a]" : "text-[#2a80c8]"}`}>{row[3]}</span><span><span className={`rounded-md px-2 py-1 text-[0.55rem] font-bold ${row[4] === "New" || row[4] === "Pending" ? "bg-[#fff1d6] text-[#b57709]" : row[4] === "Resolved" ? "bg-[#e3f5e9] text-[#22814c]" : "bg-[#e4efff] text-[#2874cf]"}`}>{row[4]}</span></span><span>{row[5]}</span><button className="grid h-7 w-7 place-items-center rounded-lg border border-[#e0e7e1] text-[#6d7c72] hover:bg-[#f2f8f3]"><Eye size={13} /></button></div>)}</div></section></div>;
}

function ProfilePage() { return <div className="max-w-2xl rounded-xl border border-[#e4e8e5] bg-white p-6"><div className="flex items-center gap-4 border-b border-[#edf0ed] pb-5"><div className="grid h-16 w-16 place-items-center rounded-full bg-[#e0f1e7] text-[#087442]"><UserRound size={28} /></div><div><h2 className="text-lg font-extrabold text-[#27352f]">BDRRMC Admin</h2><p className="text-xs text-[#7e8983]">Administrator · Barangay Malinao, Ormoc City</p></div></div><div className="mt-6 grid gap-4 sm:grid-cols-2"><label className="text-xs font-bold text-[#65746c]">Full name<input className="mt-2 w-full rounded-lg border border-[#dce4df] px-3 py-2.5 text-sm font-normal outline-none focus:border-[#087442]" value="BDRRMC Admin" readOnly /></label><label className="text-xs font-bold text-[#65746c]">Email address<input className="mt-2 w-full rounded-lg border border-[#dce4df] px-3 py-2.5 text-sm font-normal outline-none focus:border-[#087442]" value="admin@slopesense.demo" readOnly /></label></div><button className="mt-6 rounded-lg bg-[#087442] px-4 py-2.5 text-xs font-bold text-white">Save changes</button></div>; }

const psgcLocationCache = {
  citiesPromise: null,
  cities: null,
  barangaysByCityCode: new Map(),
};

const normalizeLocationQuery = (value = "") =>
  String(value)
    .toLowerCase()
    .replace(/\b(city of|municipality of|barangay|brgy\.?)\b/g, " ")
    .replace(/\bcity\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

async function fetchPsgcCitiesAndMunicipalities() {
  if (psgcLocationCache.cities) return psgcLocationCache.cities;
  if (!psgcLocationCache.citiesPromise) {
    psgcLocationCache.citiesPromise = (async () => {
      const [citiesResponse, provincesResponse] = await Promise.all([
        fetch("https://psgc.gitlab.io/api/cities-municipalities/"),
        fetch("https://psgc.gitlab.io/api/provinces/").catch(() => null),
      ]);
      if (!citiesResponse.ok) throw new Error("Unable to load Philippine cities and municipalities.");
      const rawCities = await citiesResponse.json();
      const rawProvinces = provincesResponse?.ok ? await provincesResponse.json() : [];
      const provinceMap = new Map(
        (Array.isArray(rawProvinces) ? rawProvinces : []).map((province) => [province.code, province.name])
      );
      const formatted = (Array.isArray(rawCities) ? rawCities : [])
        .map((item) => {
          const provinceName = item.provinceCode ? provinceMap.get(item.provinceCode) || "" : "";
          const typeLabel = item.isCity || /city/i.test(String(item.name || "")) ? "City" : "Municipality";
          return {
            code: item.code,
            name: item.name,
            sublabel: provinceName || typeLabel,
            normalized: normalizeLocationQuery(item.name),
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name));
      psgcLocationCache.cities = formatted;
      return formatted;
    })().catch((error) => {
      psgcLocationCache.citiesPromise = null;
      throw error;
    });
  }
  return psgcLocationCache.citiesPromise;
}

async function fetchPsgcBarangays(cityCode) {
  if (!cityCode) return [];
  if (psgcLocationCache.barangaysByCityCode.has(cityCode)) {
    return psgcLocationCache.barangaysByCityCode.get(cityCode);
  }
  const response = await fetch(`https://psgc.gitlab.io/api/cities-municipalities/${encodeURIComponent(cityCode)}/barangays/`);
  if (!response.ok) throw new Error("Unable to load barangays for the selected city/municipality.");
  const rawBarangays = await response.json();
  const formatted = (Array.isArray(rawBarangays) ? rawBarangays : [])
    .map((item) => ({
      code: item.code,
      name: item.name,
      sublabel: "Barangay",
      normalized: normalizeLocationQuery(item.name),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  psgcLocationCache.barangaysByCityCode.set(cityCode, formatted);
  return formatted;
}

function SearchableLocationInput({
  label,
  value,
  onChange,
  onSelect,
  options = [],
  loading = false,
  placeholder = "Search location...",
  emptyMessage = "No matching locations found.",
  helperText = "",
}) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const containerRef = useRef(null);

  useEffect(() => {
    const handleOutsideClick = (event) => {
      if (containerRef.current && !containerRef.current.contains(event.target)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handleOutsideClick);
    return () => document.removeEventListener("mousedown", handleOutsideClick);
  }, []);

  const filteredOptions = useMemo(() => {
    const rawQuery = String(value || "").trim().toLowerCase();
    const normalizedQuery = normalizeLocationQuery(value);
    if (!rawQuery) return options.slice(0, 60);
    const startsWith = [];
    const contains = [];
    for (const option of options) {
      const nameLower = option.name.toLowerCase();
      const subLower = (option.sublabel || "").toLowerCase();
      if (nameLower.startsWith(rawQuery) || (normalizedQuery && option.normalized.startsWith(normalizedQuery))) {
        startsWith.push(option);
      } else if (
        nameLower.includes(rawQuery) ||
        subLower.includes(rawQuery) ||
        (normalizedQuery && option.normalized.includes(normalizedQuery))
      ) {
        contains.push(option);
      }
    }
    return [...startsWith, ...contains].slice(0, 60);
  }, [options, value]);

  useEffect(() => {
    setActiveIndex(0);
  }, [value, open]);

  const handleKeyDown = (event) => {
    if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      setOpen(true);
      return;
    }
    if (!open) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((index) => Math.min(filteredOptions.length - 1, index + 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((index) => Math.max(0, index - 1));
    } else if (event.key === "Enter" && filteredOptions[activeIndex]) {
      event.preventDefault();
      onSelect(filteredOptions[activeIndex]);
      setOpen(false);
    } else if (event.key === "Escape") {
      setOpen(false);
    }
  };

  return (
    <div ref={containerRef} className="relative text-xs font-bold text-[#65746c]">
      <label className="block">
        {label}
        <div className="mt-2 flex items-center gap-2 rounded-lg border border-[#dce4df] bg-white px-3 py-2 focus-within:border-[#087442] focus-within:ring-2 focus-within:ring-[#087442]/10">
          <Search size={15} className="shrink-0 text-[#64748b]" />
          <input
            type="text"
            role="combobox"
            aria-expanded={open}
            aria-autocomplete="list"
            value={value}
            placeholder={placeholder}
            onFocus={() => setOpen(true)}
            onChange={(event) => {
              onChange(event.target.value);
              setOpen(true);
            }}
            onKeyDown={handleKeyDown}
            className="min-w-0 flex-1 bg-transparent py-0.5 text-sm font-normal text-[#1e293b] outline-none placeholder:text-[#94a3b8]"
          />
          {value && (
            <button
              type="button"
              aria-label={`Clear ${label}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                onChange("");
                setOpen(true);
              }}
              className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-[#64748b] hover:bg-slate-100"
            >
              <X size={14} />
            </button>
          )}
          <button
            type="button"
            aria-label={`Toggle ${label} list`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setOpen((current) => !current)}
            className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-[#64748b] hover:bg-slate-100"
          >
            <ChevronDown size={15} className={`transition-transform ${open ? "rotate-180" : ""}`} />
          </button>
        </div>
      </label>

      {helperText && <p className="mt-1 text-[11px] font-medium text-[#64748b]">{helperText}</p>}

      {open && (
        <div
          role="listbox"
          className="absolute left-0 right-0 top-[calc(100%+4px)] z-30 max-h-60 overflow-y-auto rounded-xl border border-[#dfe7e1] bg-white p-1.5 shadow-[0_14px_30px_rgba(15,23,42,0.12)]"
        >
          {loading ? (
            <div className="px-3 py-3 text-xs font-medium text-[#64748b]">Loading locations…</div>
          ) : filteredOptions.length === 0 ? (
            <div className="px-3 py-3 text-xs font-medium text-[#64748b]">{emptyMessage}</div>
          ) : (
            filteredOptions.map((option, index) => (
              <button
                key={option.code || option.name}
                type="button"
                role="option"
                aria-selected={index === activeIndex}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  onSelect(option);
                  setOpen(false);
                }}
                className={`flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-xs transition ${
                  index === activeIndex ? "bg-[#edf6f0] text-[#087442]" : "text-[#1e293b] hover:bg-[#f8faf9]"
                }`}
              >
                <span className="truncate font-semibold">{option.name}</span>
                {option.sublabel && <span className="shrink-0 text-[11px] font-medium text-[#64748b]">{option.sublabel}</span>}
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}

function ReferenceProfilePage({ profile, setProfile, preferences, setPreferences, currentUser }) {
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState(profile);
  const [cityOptions, setCityOptions] = useState([]);
  const [loadingCities, setLoadingCities] = useState(false);
  const [selectedCityCode, setSelectedCityCode] = useState("");
  const [barangayOptions, setBarangayOptions] = useState([]);
  const [loadingBarangays, setLoadingBarangays] = useState(false);
  const [locationError, setLocationError] = useState("");
  const [passwordModalOpen, setPasswordModalOpen] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);
  const [savingPreferences, setSavingPreferences] = useState(false);
  const [passwordForm, setPasswordForm] = useState({
    currentPassword: "",
    newPassword: "",
    confirmPassword: "",
  });
  const accountId = currentUser?.uid ? `BDRRMC-ADMIN-${currentUser.uid.slice(0, 8).toUpperCase()}` : "BDRRMC-ADMIN-";
  const formatAccountDate = (value) => value ? new Date(value).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }) : "Not available";
  const activityRows = [
    currentUser?.metadata?.lastSignInTime && [formatAccountDate(currentUser.metadata.lastSignInTime), "Login", "Successful login"],
    profile.updatedAt && [formatAccountDate(profile.updatedAt), "Updated Profile", "Profile information updated"],
  ].filter(Boolean);

  useEffect(() => {
    if (!isEditing) return undefined;
    let active = true;
    setLoadingCities(true);
    setLocationError("");
    fetchPsgcCitiesAndMunicipalities()
      .then((list) => {
        if (!active) return;
        setCityOptions(list);
      })
      .catch(() => {
        if (!active) return;
        setLocationError("Location directory unavailable right now — you can still type your city and barangay manually.");
      })
      .finally(() => {
        if (active) setLoadingCities(false);
      });
    return () => { active = false; };
  }, [isEditing]);

  useEffect(() => {
    if (!isEditing || cityOptions.length === 0) return;
    if (selectedCityCode && cityOptions.some((city) => city.code === selectedCityCode)) return;
    const normalizedCity = normalizeLocationQuery(draft.city);
    if (!normalizedCity) return;
    const match =
      cityOptions.find((city) => city.name.toLowerCase() === String(draft.city || "").trim().toLowerCase()) ||
      cityOptions.find((city) => city.normalized === normalizedCity);
    if (match) setSelectedCityCode(match.code);
  }, [isEditing, cityOptions, draft.city, selectedCityCode]);

  useEffect(() => {
    if (!isEditing || !selectedCityCode) {
      setBarangayOptions([]);
      return undefined;
    }
    let active = true;
    setLoadingBarangays(true);
    fetchPsgcBarangays(selectedCityCode)
      .then((list) => {
        if (!active) return;
        setBarangayOptions(list);
      })
      .catch(() => {
        if (!active) return;
        setBarangayOptions([]);
      })
      .finally(() => {
        if (active) setLoadingBarangays(false);
      });
    return () => { active = false; };
  }, [isEditing, selectedCityCode]);

  const handleToggleEdit = () => {
    if (isEditing) {
      setIsEditing(false);
      setDraft(profile);
      setSelectedCityCode("");
      return;
    }
    setDraft(profile);
    setSelectedCityCode("");
    setIsEditing(true);
  };

  const handleDraftFieldChange = (field) => (event) => {
    setDraft((previous) => ({ ...previous, [field]: event.target.value }));
  };

  const handleCityInputChange = (nextCity) => {
    setDraft((previous) => ({ ...previous, city: nextCity }));
    const normalized = normalizeLocationQuery(nextCity);
    const match = normalized ? cityOptions.find((city) => city.normalized === normalized) : null;
    setSelectedCityCode(match ? match.code : "");
  };

  const handleCitySelect = (option) => {
    const cityChanged = normalizeLocationQuery(option.name) !== normalizeLocationQuery(draft.city);
    setSelectedCityCode(option.code);
    setDraft((previous) => ({
      ...previous,
      city: option.name,
      barangay: cityChanged ? "" : previous.barangay,
    }));
  };

  const handleSaveProfile = async (event) => {
    event?.preventDefault?.();
    setSavingProfile(true);
    try {
      const displayName = draft.fullName?.trim() || "BDRRMC Admin";
      const phone = draft.phone?.trim() || "";
      const office = draft.office?.trim() || "";
      const barangay = draft.barangay?.trim() || "";
      const city = draft.city?.trim() || "";
      const updatedAt = new Date().toISOString();
      const user = currentUser || firebaseAuth?.currentUser;

      if (!user?.uid || !firebaseDatabase) {
        throw new Error("Your account profile is not available right now.");
      }

      await update(dbRef(firebaseDatabase, `users/${user.uid}`), {
        displayName,
        phone,
        office,
        barangay,
        city,
        updatedAt,
      });
      await updateProfile(user, { displayName });

      const nextProfile = {
        ...profile,
        fullName: displayName,
        phone,
        office,
        barangay,
        city,
        updatedAt,
      };
      setProfile(nextProfile);
      setDraft(nextProfile);
      setSavingProfile(false);
      setIsEditing(false);
      toast.success("Profile updated", {
        description: "Your account details have been permanently saved.",
      });
    } catch (error) {
      setSavingProfile(false);
      toast.error("Unable to update profile", {
        description: error?.message || "Please try again.",
      });
    }
  };

  const handleTogglePreference = (key) => {
    setPreferences((previous) => ({ ...previous, [key]: !previous[key] }));
  };

  const handleSavePreferences = async () => {
    setSavingPreferences(true);
    try {
      const user = currentUser || firebaseAuth?.currentUser;
      if (user?.uid && firebaseDatabase) {
        await update(dbRef(firebaseDatabase, `users/${user.uid}`), {
          notificationPreferences: preferences,
        });
      }
      localStorage.setItem("slopesense-notifications", JSON.stringify(preferences));
      toast.success("Notification preferences saved", {
        description: "Your alert preferences were permanently updated.",
      });
    } catch (error) {
      toast.error("Unable to save preferences", {
        description: error?.message || "Please try again.",
      });
    } finally {
      setSavingPreferences(false);
    }
  };

  const handleChangePassword = async (event) => {
    event.preventDefault();

    const user = firebaseAuth?.currentUser;

    if (!user || !user.email) {
      toast.error("You must be signed in to change the password.");
      return;
    }

    if (!passwordForm.currentPassword || !passwordForm.newPassword || !passwordForm.confirmPassword) {
      toast.error("Complete all password fields");
      return;
    }

    if (passwordForm.newPassword.length < 6) {
      toast.error("New password must be at least 6 characters");
      return;
    }

    if (passwordForm.newPassword !== passwordForm.confirmPassword) {
      toast.error("New passwords do not match");
      return;
    }

    try {
      const credential = EmailAuthProvider.credential(user.email, passwordForm.currentPassword);
      await reauthenticateWithCredential(user, credential);
      await updatePassword(user, passwordForm.newPassword);

      toast.success("Password updated", {
        description: "Your admin password has been changed successfully.",
      });

      setPasswordForm({ currentPassword: "", newPassword: "", confirmPassword: "" });
      setPasswordModalOpen(false);
    } catch (error) {
      const message =
        error?.code === "auth/wrong-password"
          ? "Your current password is incorrect."
          : error?.code === "auth/requires-recent-login"
            ? "Please sign in again before changing the password."
            : error?.message || "Unable to update the password.";

      toast.error("Password change failed", {
        description: message,
      });
    }
  };

  return (
    <div className="space-y-6">
      <section className="grid gap-6 rounded-xl border border-[#dfe7e1] bg-white p-6 shadow-[0_4px_14px_rgba(20,61,42,0.03)] md:grid-cols-[1.1fr_1fr]">
        <div className="flex items-center gap-5 border-r border-[#edf0ed] pr-6">
          <div className="grid h-20 w-20 shrink-0 place-items-center rounded-full bg-[#04783f] text-white shadow-sm">
            <UserRound size={44} />
          </div>
          <div>
            <div className="flex items-center gap-2.5">
              <h2 className="text-xl font-extrabold text-[#1e293b]">{profile.fullName}</h2>
              <span className="rounded-md bg-[#e4f5e9] px-2.5 py-1 text-xs font-bold text-[#15803d]">{profile.role}</span>
            </div>
            <p className="mt-1 text-xs font-medium text-[#64748b]">Barangay Disaster Risk Reduction and Management Committee</p>
            <div className="mt-3 space-y-1 text-xs font-semibold text-[#475569]">
              <div>{profile.email}</div>
              <div>{profile.phone}</div>
            </div>
          </div>
        </div>
        <div className="relative pt-1">
          <button
            type="button"
            onClick={handleToggleEdit}
            className="absolute right-0 top-0 rounded-lg border border-[#dfe7e1] bg-white px-3.5 py-2 text-xs font-bold text-[#334155] shadow-sm hover:bg-slate-50 transition"
          >
            {isEditing ? "Cancel" : "Edit Profile"}
          </button>
          <dl className="grid grid-cols-[130px_1fr] gap-x-4 gap-y-2.5 pr-28 text-xs">
            <dt className="font-medium text-[#64748b]">Account ID</dt>
            <dd className="font-bold text-[#1e293b]">{accountId}</dd>
            <dt className="font-medium text-[#64748b]">Role</dt>
            <dd className="font-bold text-[#1e293b]">{profile.role}</dd>
            <dt className="font-medium text-[#64748b]">Office / Position</dt>
            <dd className="font-bold text-[#1e293b]">{profile.office}</dd>
            <dt className="font-medium text-[#64748b]">Barangay</dt>
            <dd className="font-bold text-[#1e293b]">{profile.barangay || "Not set"}</dd>
            <dt className="font-medium text-[#64748b]">Municipality / City</dt>
            <dd className="font-bold text-[#1e293b]">{profile.city || "Not set"}</dd>
            <dt className="font-medium text-[#64748b]">Member Since</dt>
            <dd className="font-bold text-[#1e293b]">{formatAccountDate(profile.memberSince)}</dd>
            <dt className="font-medium text-[#64748b]">Last Login</dt>
            <dd className="font-bold text-[#1e293b]">{formatAccountDate(profile.lastLogin)}</dd>
          </dl>
        </div>
      </section>

      {isEditing && (
        <form
          onSubmit={handleSaveProfile}
          className="rounded-xl border border-[#dfe7e1] bg-white p-6 shadow-[0_4px_14px_rgba(20,61,42,0.03)]"
        >
          <div className="mb-4 border-b border-[#edf0ed] pb-3.5">
            <h3 className="text-base font-extrabold text-[#15803d]">Edit Profile</h3>
          </div>
          {locationError && (
            <p className="mb-4 rounded-lg border border-[#fed7aa] bg-[#fff7ed] px-3 py-2 text-xs font-medium text-[#9a3412]">
              {locationError}
            </p>
          )}
          <div className="grid gap-4 md:grid-cols-2">
            <label className="text-xs font-bold text-[#65746c]">
              Full name
              <input
                className="mt-2 w-full rounded-lg border border-[#dce4df] px-3 py-2.5 text-sm font-normal text-[#1e293b] outline-none focus:border-[#087442]"
                value={draft.fullName}
                onChange={handleDraftFieldChange("fullName")}
              />
            </label>
            <label className="text-xs font-bold text-[#65746c]">
              Email address
              <input
                readOnly
                disabled
                className="mt-2 w-full cursor-not-allowed rounded-lg border border-[#dce4df] bg-[#f8faf9] px-3 py-2.5 text-sm font-normal text-[#64748b] outline-none"
                value={draft.email}
              />
            </label>
            <label className="text-xs font-bold text-[#65746c]">
              Phone number
              <input
                className="mt-2 w-full rounded-lg border border-[#dce4df] px-3 py-2.5 text-sm font-normal text-[#1e293b] outline-none focus:border-[#087442]"
                value={draft.phone}
                onChange={handleDraftFieldChange("phone")}
              />
            </label>
            <label className="text-xs font-bold text-[#65746c]">
              Role
              <input
                readOnly
                disabled
                className="mt-2 w-full cursor-not-allowed rounded-lg border border-[#dce4df] bg-[#f8faf9] px-3 py-2.5 text-sm font-normal text-[#64748b] outline-none"
                value={draft.role}
              />
            </label>
            <label className="text-xs font-bold text-[#65746c]">
              Office / Position
              <input
                className="mt-2 w-full rounded-lg border border-[#dce4df] px-3 py-2.5 text-sm font-normal text-[#1e293b] outline-none focus:border-[#087442]"
                value={draft.office}
                onChange={handleDraftFieldChange("office")}
              />
            </label>
            <SearchableLocationInput
              label="Municipality / City"
              value={draft.city}
              onChange={handleCityInputChange}
              onSelect={handleCitySelect}
              options={cityOptions}
              loading={loadingCities}
              placeholder="Search municipality or city..."
              emptyMessage="No matching municipality or city found."
            />
            <SearchableLocationInput
              label="Barangay"
              value={draft.barangay}
              onChange={(nextBarangay) => setDraft((previous) => ({ ...previous, barangay: nextBarangay }))}
              onSelect={(option) => setDraft((previous) => ({ ...previous, barangay: option.name }))}
              options={barangayOptions}
              loading={loadingBarangays}
              placeholder={selectedCityCode ? "Search barangay..." : "Select a municipality/city first or type..."}
              emptyMessage={
                selectedCityCode
                  ? "No matching barangay found — you can keep your typed text."
                  : "Select a Municipality / City from the list to browse its barangays."
              }
              helperText={selectedCityCode ? "" : "Pick a Municipality / City above to load its barangays."}
            />
          </div>
          <div className="mt-6 flex justify-end gap-2">
            <button
              type="button"
              onClick={handleToggleEdit}
              disabled={savingProfile}
              className="rounded-lg border border-[#dfe7e1] bg-white px-4 py-2.5 text-xs font-bold text-[#334155] hover:bg-slate-50 transition disabled:opacity-60"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={savingProfile}
              className="rounded-lg bg-[#087442] px-5 py-2.5 text-xs font-bold text-white shadow-sm hover:bg-[#065e35] transition disabled:cursor-not-allowed disabled:opacity-70"
            >
              {savingProfile ? "Saving..." : "Save changes"}
            </button>
          </div>
        </form>
      )}

      <div className="grid gap-6 xl:grid-cols-[1.1fr_1fr]">
        <div className="space-y-6">
          <section className="rounded-xl border border-[#dfe7e1] bg-white p-6 shadow-[0_4px_14px_rgba(20,61,42,0.03)]">
            <div className="mb-4 border-b border-[#edf0ed] pb-3.5">
              <h3 className="text-base font-extrabold text-[#15803d]">Account Security</h3>
              <p className="mt-1 text-xs text-[#64748b]">Update your password and manage account security.</p>
            </div>
            <div className="space-y-3.5 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-bold text-[#334155]">Password</span>
                <span className="font-mono text-[#64748b]">••••••••</span>
                <button
                  type="button"
                  onClick={() => setPasswordModalOpen(true)}
                  className="rounded-lg border border-[#dfe7e1] bg-white px-3 py-1.5 text-xs font-bold text-[#334155] hover:bg-slate-50 transition"
                >
                  Change Password
                </button>
              </div>
            </div>
          </section>

          <section className="rounded-xl border border-[#dfe7e1] bg-white p-6 shadow-[0_4px_14px_rgba(20,61,42,0.03)]">
            <h3 className="text-base font-extrabold text-[#15803d]">Recent Account Activity</h3>
            <p className="mt-1 text-xs text-[#64748b]">Your recent login activity and account actions.</p>
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[#e5e9e6] pb-3 text-[0.7rem] font-extrabold uppercase tracking-wider text-[#64748b]">
                    <th className="pb-2.5 pr-3 font-extrabold">Date & Time</th>
                    <th className="pb-2.5 pr-3 font-extrabold">Activity</th>
                    <th className="pb-2.5 font-extrabold">Details</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#f1f5f9]">
                  {activityRows.length ? activityRows.map((row) => (
                    <tr key={row[0]} className="text-xs text-[#475569]">
                      <td className="py-2.5 pr-3 whitespace-nowrap">{row[0]}</td>
                      <td className="py-2.5 pr-3 font-bold text-[#15803d] whitespace-nowrap">{row[1]}</td>
                      <td className="py-2.5">{row[2]}</td>
                    </tr>
                  )) : <tr><td colSpan="3" className="py-4 text-center text-[#64748b]">No account activity available.</td></tr>}
                </tbody>
              </table>
            </div>
          </section>
        </div>

        <section className="rounded-xl border border-[#dfe7e1] bg-white p-6 shadow-[0_4px_14px_rgba(20,61,42,0.03)] flex flex-col justify-between">
          <div>
            <h3 className="text-base font-extrabold text-[#15803d]">Notification Preferences</h3>
            <p className="mt-1 text-xs text-[#64748b]">Choose how you want to receive notifications.</p>
            <div className="mt-5 space-y-4">
              {[
                ["System Alerts", "Critical alerts from the slope monitoring system", "systemAlerts"],
                ["Incident Updates", "Updates on incident reports and their status", "incidentUpdates"],
                ["Safety Announcements", "New safety announcements and advisories", "safetyAnnouncements"],
                ["System Maintenance", "Notifications about system maintenance", "systemMaintenance"],
                ["Weekly Reports", "Receive weekly summary reports", "weeklyReports"],
              ].map(([name, detail, key]) => (
                <div key={key} className="flex items-center justify-between py-1">
                  <div>
                    <div className="text-xs font-extrabold text-[#1e293b]">{name}</div>
                    <div className="mt-0.5 text-[11px] text-[#64748b]">{detail}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleTogglePreference(key)}
                    aria-label={`Toggle ${name}`}
                    className={`relative h-5 w-10 shrink-0 cursor-pointer rounded-full transition ${preferences[key] ? "bg-[#087442]" : "bg-[#cbd5e1]"}`}
                  >
                    <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all shadow-sm ${preferences[key] ? "right-0.5" : "left-0.5"}`} />
                  </button>
                </div>
              ))}
            </div>
          </div>
          <button
            type="button"
            onClick={handleSavePreferences}
            disabled={savingPreferences}
            className="mt-8 rounded-lg bg-[#087442] px-5 py-2.5 text-xs font-bold text-white shadow-sm hover:bg-[#065e35] transition self-start disabled:cursor-not-allowed disabled:opacity-70"
          >
            {savingPreferences ? "Saving..." : "Save Preferences"}
          </button>
        </section>
      </div>

      {passwordModalOpen && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-[#143a28]/35 px-4" role="presentation">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="password-change-title"
            className="w-full max-w-md rounded-xl border border-[#dfe7e1] bg-white p-6 shadow-[0_20px_50px_rgba(20,61,42,0.2)]"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 id="password-change-title" className="text-lg font-extrabold text-[#1e293b]">Change Password</h2>
                <p className="mt-1 text-xs text-[#64748b]">Update your admin password securely.</p>
              </div>
              <button
                type="button"
                onClick={() => setPasswordModalOpen(false)}
                className="rounded-lg border border-[#dfe7e1] bg-white px-2 py-1 text-xs font-bold text-[#334155] hover:bg-slate-50 transition"
              >
                Close
              </button>
            </div>

            <form onSubmit={handleChangePassword} className="mt-5 space-y-4">
              <label className="block text-xs font-bold text-[#334155]">
                Current password
                <input
                  type="password"
                  value={passwordForm.currentPassword}
                  onChange={(event) => setPasswordForm((previous) => ({ ...previous, currentPassword: event.target.value }))}
                  className="mt-2 w-full rounded-lg border border-[#dce4df] px-3 py-2.5 text-sm font-normal text-[#1e293b] outline-none focus:border-[#087442]"
                />
              </label>
              <label className="block text-xs font-bold text-[#334155]">
                New password
                <input
                  type="password"
                  value={passwordForm.newPassword}
                  onChange={(event) => setPasswordForm((previous) => ({ ...previous, newPassword: event.target.value }))}
                  className="mt-2 w-full rounded-lg border border-[#dce4df] px-3 py-2.5 text-sm font-normal text-[#1e293b] outline-none focus:border-[#087442]"
                />
              </label>
              <label className="block text-xs font-bold text-[#334155]">
                Confirm new password
                <input
                  type="password"
                  value={passwordForm.confirmPassword}
                  onChange={(event) => setPasswordForm((previous) => ({ ...previous, confirmPassword: event.target.value }))}
                  className="mt-2 w-full rounded-lg border border-[#dce4df] px-3 py-2.5 text-sm font-normal text-[#1e293b] outline-none focus:border-[#087442]"
                />
              </label>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setPasswordModalOpen(false)}
                  className="rounded-lg border border-[#dfe7e1] bg-white px-4 py-2 text-xs font-bold text-[#334155] hover:bg-slate-50 transition"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rounded-lg bg-[#087442] px-4 py-2 text-xs font-bold text-white hover:bg-[#065e35] transition"
                >
                  Save Password
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

function Sidebar({ page, setPage, open, setOpen, onLogout }) {
  const items = [
    ["dashboard", HomeIcon, "Dashboard"],
    ["sensors", Activity, "Sensor Monitoring"],
    ["alerts", Bell, "Alerts"],
    ["incidents", FileText, "Incident Reports"],
    ["announcements", Megaphone, "Safety Announcements"],
    ["profile", UserRound, "Profile"],
  ];
  return (
    <>
      <aside
        className={`app-sidebar fixed inset-y-0 left-0 z-40 flex sidebar-terrain w-64 flex-col transition-transform duration-200 md:static md:min-h-screen md:h-auto md:self-stretch ${
          open ? "translate-x-0 md:flex" : "-translate-x-full md:hidden"
        }`}
      >
        <div className="app-sidebar-brand flex h-[76px] shrink-0 items-center px-6">
          <Logo small />
          <button
            onClick={() => setOpen(false)}
            className="ml-auto grid h-8 w-8 place-items-center rounded-lg text-[#7c8a81] md:hidden"
          >
            <X size={17} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6">
          <nav className="app-sidebar-nav space-y-2" aria-label="Main navigation">
            {items.map(([id, Icon, label]) => (
              <button
                key={id}
                onClick={() => setPage(id)}
                className={`app-nav-item flex w-full items-center gap-3.5 rounded-xl px-4 py-3 text-left text-sm font-semibold transition ${
                  page === id
                    ? "app-nav-item-active"
                    : "text-[#24352d] hover:border-[#b9d8c5] hover:bg-[#edf7f0] hover:text-[#006b37]"
                }`}
                aria-current={page === id ? "page" : undefined}
              >
                <Icon size={20} strokeWidth={2.2} />
                {label}
              </button>
            ))}
            <button
              onClick={onLogout}
              className="app-nav-item flex w-full items-center gap-3.5 rounded-xl px-4 py-3 text-left text-sm font-semibold text-[#24352d] transition hover:border-[#fecaca] hover:bg-[#fef2f2] hover:text-[#dc2626]"
            >
              <LogOut size={20} strokeWidth={2.2} />
              Logout
            </button>
          </nav>
        </div>
      </aside>
      {open && (
        <button
          className="fixed inset-0 z-30 bg-[#143a28]/25 md:hidden"
          onClick={() => setOpen(false)}
          aria-label="Close navigation"
        />
      )}
    </>
  );
}

function ResetPasswordAction({ onBackToLogin }) {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get("mode");
  const oobCode = params.get("oobCode") || "";
  const [email, setEmail] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [status, setStatus] = useState("checking");
  const [message, setMessage] = useState("Validating your password reset link...");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let active = true;

    if (!firebaseAuth || mode !== "resetPassword" || !oobCode) {
      setStatus("invalid");
      setMessage("This password reset link is incomplete or invalid.");
      return undefined;
    }

    verifyPasswordResetCode(firebaseAuth, oobCode)
      .then((accountEmail) => {
        if (!active) return;
        setEmail(accountEmail);
        setStatus("ready");
        setMessage("");
      })
      .catch((error) => {
        if (!active) return;
        setStatus("invalid");
        setMessage(error?.code === "auth/expired-action-code" ? "This password reset link has expired. Request a new link from the login page." : "This password reset link is invalid or has already been used.");
      });

    return () => { active = false; };
  }, [mode, oobCode]);

  const handleReset = async (event) => {
    event.preventDefault();
    if (newPassword.length < 6) {
      setMessage("Use a password with at least 6 characters.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setMessage("The new passwords do not match.");
      return;
    }

    try {
      setSubmitting(true);
      setMessage("");
      await confirmPasswordReset(firebaseAuth, oobCode, newPassword);
      setStatus("success");
      setMessage("Your password has been changed successfully. You can now sign in with the new password.");
      localStorage.removeItem("slopesense-remember-password");
    } catch (error) {
      setMessage(error?.code === "auth/expired-action-code" ? "This password reset link has expired. Request a new link." : error?.message || "Unable to change the password.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="login-reference-scene relative isolate grid min-h-screen place-items-center overflow-hidden bg-white px-5 py-10">
      <DotField />
      <section className="relative z-10 w-full max-w-md rounded-2xl border border-[#dfe7e1] bg-white/95 p-6 shadow-[0_20px_50px_rgba(0,107,55,0.08)] backdrop-blur-sm sm:p-8">
        <div className="text-center"><Logo small /><h1 className="mt-6 text-2xl font-extrabold tracking-tight text-[#006b37]">Change Password</h1><p className="mt-2 text-sm text-[#64748b]">Create a new password for your SlopeSense account.</p></div>

        {status === "checking" && <div className="mt-7 rounded-xl border border-[#dfe7e1] bg-[#f6faf7] p-4 text-center text-sm text-[#526057]">{message}</div>}

        {status === "invalid" && (
          <div className="mt-7"><div className="rounded-xl border border-[#fecaca] bg-[#fef2f2] p-4 text-sm leading-6 text-[#991b1b]">{message}</div><button onClick={onBackToLogin} className="mt-5 w-full rounded-xl bg-[#006b37] px-4 py-3 text-sm font-bold text-white hover:bg-[#00522a]">Back to Login</button></div>
        )}

        {status === "ready" && (
          <form onSubmit={handleReset} className="mt-7 space-y-4">
            <div className="rounded-lg bg-[#f6faf7] px-3 py-2.5 text-xs text-[#526057]">Resetting password for <span className="font-bold text-[#27352f]">{email}</span></div>
            <label className="block text-sm font-bold text-[#27352f]">New password<input type="password" autoComplete="new-password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} className="mt-2 w-full rounded-xl border border-[#cbd5e1] px-4 py-3 font-normal outline-none focus:border-[#006b37] focus:ring-2 focus:ring-[#006b37]/15" required /></label>
            <label className="block text-sm font-bold text-[#27352f]">Confirm new password<input type="password" autoComplete="new-password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} className="mt-2 w-full rounded-xl border border-[#cbd5e1] px-4 py-3 font-normal outline-none focus:border-[#006b37] focus:ring-2 focus:ring-[#006b37]/15" required /></label>
            {message && <div className="rounded-lg border border-[#fed7aa] bg-[#fff7ed] px-3 py-2 text-xs text-[#9a3412]">{message}</div>}
            <button type="submit" disabled={submitting} className="w-full rounded-xl bg-[#006b37] px-4 py-3 text-sm font-bold text-white hover:bg-[#00522a] disabled:cursor-not-allowed disabled:opacity-60">{submitting ? "Changing Password..." : "Change Password"}</button>
          </form>
        )}

        {status === "success" && (
          <div className="mt-7"><div className="rounded-xl border border-[#bbf7d0] bg-[#ecfdf5] p-4 text-sm leading-6 text-[#166534]">{message}</div><button onClick={onBackToLogin} className="mt-5 w-full rounded-xl bg-[#006b37] px-4 py-3 text-sm font-bold text-white hover:bg-[#00522a]">Continue to Login</button></div>
        )}
      </section>
    </main>
  );
}

function ForgotPassword({ onBack }) {
  const [email, setEmail] = useState(() => localStorage.getItem("slopesense-remember-email") || "");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [emailSent, setEmailSent] = useState(false);

  const handleSubmit = async (event) => {
    event.preventDefault();

    if (!firebaseAuth) {
      toast.error("Firebase Auth is not configured", {
        description: "Add your Firebase credentials to the project .env file first.",
      });
      return;
    }

    if (!email.trim()) {
      toast.error("Email is required", {
        description: "Please enter your account email address.",
      });
      return;
    }

    try {
      setIsSubmitting(true);
      await sendPasswordResetEmail(firebaseAuth, email.trim());
      setEmailSent(true);
      toast.success("Reset link sent", {
        description: "A password reset email has been sent to your inbox.",
      });
    } catch (error) {
      const message =
        error?.code === "auth/user-not-found"
          ? "No account is registered with that email address."
          : error?.message || "Unable to send the reset email right now.";

      toast.error("Password reset failed", {
        description: message,
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <main className="login-reference-scene relative isolate min-h-screen overflow-hidden bg-white">
      <DotField />
      <section className="relative z-10 grid min-h-screen overflow-hidden lg:grid-cols-2">
        <div className="relative flex min-h-[260px] items-center justify-center px-6 py-10 lg:min-h-full">
          <div className="relative z-10 text-center max-w-md">
            <Logo stacked />
            <div className="mt-8 flex items-center justify-center gap-4">
              <span className="h-px w-24 bg-[#cbd5e1]" />
              <ShieldCheck size={24} className="text-[#006b37] shrink-0" />
              <span className="h-px w-24 bg-[#cbd5e1]" />
            </div>
            <p className="mt-3.5 text-sm font-medium text-[#475569]">
              Monitoring Slopes. Protecting Communities.
            </p>
          </div>
        </div>

        <div className="relative flex items-center justify-center px-6 py-10 sm:px-8 lg:px-16">
          <form
            className="relative z-10 w-full max-w-[460px] rounded-2xl border border-[#dfe7e1] bg-white/95 p-6 sm:p-8 shadow-[0_20px_50px_rgba(0,107,55,0.06)] backdrop-blur-sm"
            onSubmit={handleSubmit}
          >
            <button
              type="button"
              onClick={onBack}
              className="mb-4 inline-flex items-center gap-2 text-sm font-bold text-[#006b37] hover:underline"
            >
              <ArrowLeft size={16} />
              Back to login
            </button>

            <h1 className="text-center text-3xl font-extrabold tracking-tight text-[#006b37]">
              Forgot Password?
            </h1>
            <p className="mt-2 text-center text-sm font-medium text-[#64748b]">
              We’ll send a reset link to your account email.
            </p>

            <div className="mt-8 space-y-5">
              <label className="block text-sm font-bold text-[#1e293b]">
                Email Address
                <span className="mt-2 flex h-12 items-center rounded-xl border border-[#cbd5e1] bg-white px-4 text-[#006b37] focus-within:border-[#006b37] focus-within:ring-2 focus-within:ring-[#006b37]/15 transition">
                  <Mail size={18} strokeWidth={2} className="shrink-0 text-[#006b37]" />
                  <input
                    className="min-w-0 flex-1 bg-transparent px-3 text-sm font-normal text-[#1e293b] outline-none placeholder:text-[#94a3b8]"
                    placeholder="Enter your email"
                    type="email"
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    required
                  />
                </span>
              </label>

              {emailSent && (
                <div className="rounded-xl border border-[#bbf7d0] bg-[#ecfdf5] px-3 py-2 text-sm text-[#065f46]">
                  Password reset instructions were sent. Please check your inbox and spam folder.
                </div>
              )}

              <button
                type="submit"
                disabled={isSubmitting}
                className="flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-[#005c2e] text-base font-bold text-white shadow-md hover:bg-[#004724] transition active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-70"
              >
                <Mail size={18} />
                {isSubmitting ? "Sending..." : "Send Reset Link"}
              </button>
            </div>

            <div className="mt-7 text-center text-xs font-medium text-[#64748b]">
              © 2026 SlopeSense. All rights reserved.
            </div>
          </form>
        </div>
      </section>
    </main>
  );
}

function Login({ onEnter, onForgotPassword }) {
  const [showPassword, setShowPassword] = useState(false);
  const [email, setEmail] = useState(() => localStorage.getItem("slopesense-remember-email") || "");
  const [password, setPassword] = useState(() => localStorage.getItem("slopesense-remember-password") || "");
  const [rememberMe, setRememberMe] = useState(() => localStorage.getItem("slopesense-remember-enabled") === "true");
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (rememberMe) {
      localStorage.setItem("slopesense-remember-email", email);
      localStorage.setItem("slopesense-remember-enabled", "true");
    } else {
      localStorage.removeItem("slopesense-remember-email");
      localStorage.removeItem("slopesense-remember-enabled");
    }
  }, [email, rememberMe]);

  const handleSubmit = async (event) => {
    event.preventDefault();

    if (!firebaseAuth) {
      toast.error("Firebase Auth is not configured", {
        description: "Add your Firebase credentials to the project .env file first.",
      });
      return;
    }

    try {
      setIsSubmitting(true);
      await signInWithEmailAndPassword(firebaseAuth, email.trim(), password);

      if (rememberMe) {
        localStorage.setItem("slopesense-remember-email", email.trim());
        localStorage.setItem("slopesense-remember-password", password);
        localStorage.setItem("slopesense-remember-enabled", "true");
      } else {
        localStorage.removeItem("slopesense-remember-email");
        localStorage.removeItem("slopesense-remember-password");
        localStorage.removeItem("slopesense-remember-enabled");
      }

      onEnter();
    } catch (error) {
      const message =
        error?.code === "auth/invalid-credential"
          ? "Invalid admin email or password."
          : error?.message || "Unable to sign in with Firebase.";

      toast.error("Admin login failed", {
        description: message,
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <main className="login-reference-scene relative isolate min-h-screen overflow-hidden bg-white">
      <DotField />
      <section className="relative z-10 grid min-h-screen overflow-hidden lg:grid-cols-2">
        <div className="relative flex min-h-[340px] items-center justify-center px-6 py-12 lg:min-h-full">
          <div className="relative z-10 text-center max-w-md">
            <Logo stacked />
            <div className="mt-8 flex items-center justify-center gap-4">
              <span className="h-px w-24 bg-[#cbd5e1]" />
              <ShieldCheck size={24} className="text-[#006b37] shrink-0" />
              <span className="h-px w-24 bg-[#cbd5e1]" />
            </div>
            <p className="mt-3.5 text-sm font-medium text-[#475569]">
              Monitoring Slopes. Protecting Communities.
            </p>
          </div>
        </div>

        <div className="relative flex items-center justify-center px-6 py-12 lg:px-16">
          <form
            className="relative z-10 w-full max-w-[460px] rounded-2xl border border-[#dfe7e1] bg-white/95 p-8 sm:p-10 shadow-[0_20px_50px_rgba(0,107,55,0.06)] backdrop-blur-sm"
            onSubmit={handleSubmit}
          >
            <h1 className="text-center text-3xl font-extrabold tracking-tight text-[#006b37]">
              Welcome Back!
            </h1>
            <p className="mt-2 text-center text-sm font-medium text-[#64748b]">
              Sign in to your BDRRMC account
            </p>

            <div className="mt-8 space-y-5">
              <label className="block text-sm font-bold text-[#1e293b]">
                Email Address
                <span className="mt-2 flex h-12 items-center rounded-xl border border-[#cbd5e1] bg-white px-4 text-[#006b37] focus-within:border-[#006b37] focus-within:ring-2 focus-within:ring-[#006b37]/15 transition">
                  <Mail size={18} strokeWidth={2} className="shrink-0 text-[#006b37]" />
                  <input
                    className="min-w-0 flex-1 bg-transparent px-3 text-sm font-normal text-[#1e293b] outline-none placeholder:text-[#94a3b8]"
                    placeholder="Enter your email"
                    type="email"
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    required
                  />
                </span>
              </label>

              <label className="block text-sm font-bold text-[#1e293b]">
                Password
                <span className="mt-2 flex h-12 items-center rounded-xl border border-[#cbd5e1] bg-white px-4 text-[#006b37] focus-within:border-[#006b37] focus-within:ring-2 focus-within:ring-[#006b37]/15 transition">
                  <Lock size={18} strokeWidth={2} className="shrink-0 text-[#006b37]" />
                  <input
                    className="min-w-0 flex-1 bg-transparent px-3 text-sm font-normal text-[#1e293b] outline-none placeholder:text-[#94a3b8]"
                    placeholder="Enter your password"
                    type={showPassword ? "text" : "password"}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    aria-label="Toggle password visibility"
                    className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-[#64748b] hover:bg-[#f1f5f9] transition"
                  >
                    <Eye size={18} />
                  </button>
                </span>
              </label>

              <div className="flex items-center justify-between gap-4 text-sm">
                <label className="flex items-center gap-2 text-[#475569] font-medium cursor-pointer">
                  <input
                    type="checkbox"
                    checked={rememberMe}
                    onChange={(event) => setRememberMe(event.target.checked)}
                    className="h-4 w-4 rounded border-[#cbd5e1] accent-[#006b37] cursor-pointer"
                  />
                  Remember me
                </label>
                <button type="button" onClick={onForgotPassword} className="font-bold text-[#006b37] hover:underline">
                  Forgot password?
                </button>
              </div>

              <button
                type="submit"
                disabled={isSubmitting}
                className="flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-[#005c2e] text-base font-bold text-white shadow-md hover:bg-[#004724] transition active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-70"
              >
                <LogIn size={19} />
                {isSubmitting ? "Signing in..." : "Log In"}
              </button>
            </div>

            <div className="mt-7 flex items-center gap-4 text-xs font-medium text-[#94a3b8]">
              <span className="h-px flex-1 bg-[#e2e8f0]" />
              <span>or</span>
              <span className="h-px flex-1 bg-[#e2e8f0]" />
            </div>

            <div className="mt-6 text-center text-xs font-medium text-[#64748b]">
              © 2026 SlopeSense. All rights reserved.
            </div>
          </form>
        </div>
      </section>
    </main>
  );
}

export default function Home() {
  const defaultProfile = {
    fullName: "BDRRMC Admin",
    email: "",
    phone: "",
    role: "Administrator",
    office: "BDRRMC Administrator",
    barangay: "",
    city: "",
    memberSince: "",
    lastLogin: "",
    updatedAt: "",
  };

  const defaultPreferences = {
    systemAlerts: true,
    incidentUpdates: true,
    safetyAnnouncements: true,
    systemMaintenance: false,
    weeklyReports: false,
  };
  const LAST_SENSOR_ALERT_KEY = "slopesense-last-sensor-alert";

  const [page, setPage] = useState(() => {
    const actionParams = new URLSearchParams(window.location.search);
    if (window.location.pathname === "/auth/action" || window.location.pathname === "/__/auth/action" || actionParams.get("mode") === "resetPassword") return "reset-password";
    // Always require an explicit login after opening the web URL. Firebase's
    // persisted session must not bypass the login screen on a fresh visit.
    return "login";
  });
  const [authReady, setAuthReady] = useState(false);
  const [authUser, setAuthUser] = useState(null);
  const [isAdmin, setIsAdmin] = useState(false);
  useEffect(() => {
    if (!firebaseAuth) {
      setAuthReady(true);
      setPage("login");
      return undefined;
    }
    return onAuthStateChanged(firebaseAuth, (user) => {
      setAuthUser(user);
      setAuthReady(true);
      setPage((currentPage) => {
        if (user) return currentPage === "login" || currentPage === "forgot-password" ? "dashboard" : currentPage;
        return currentPage === "reset-password" ? currentPage : "login";
      });
    });
  }, []);
  useEffect(() => {
    let active = true;
    if (!authUser) { setIsAdmin(false); return undefined; }
    const profileRef = dbRef(firebaseDatabase, `users/${authUser.uid}`);
    const unsubscribe = onValue(profileRef, (snapshot) => {
      const profile = snapshot.val() || {};
      setIsAdmin(profile.admin === true || ["admin", "administrator", "bdrrmc"].includes(String(profile.role || "").toLowerCase()));
    }, () => setIsAdmin(false));
    return () => { active = false; unsubscribe(); };
  }, [authUser]);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [alertSettingsOpen, setAlertSettingsOpen] = useState(false);
  const [announcementFormOpen, setAnnouncementFormOpen] = useState(false);
  const [markAllAlertsTrigger, setMarkAllAlertsTrigger] = useState(0);
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  const [profile, setProfile] = useState(() => {
    return defaultProfile;
  });

  useEffect(() => {
    if (!firebaseDatabase || !authUser?.uid) return undefined;

    const profileRef = dbRef(firebaseDatabase, `users/${authUser.uid}`);
    const unsubscribe = onValue(profileRef, (snapshot) => {
      const account = snapshot.val() ?? {};

      setProfile((previous) => ({
        ...previous,
        fullName: account.displayName?.trim() || authUser.displayName?.trim() || "BDRRMC Admin",
        email: authUser.email || account.email || "",
        phone: account.phone || "",
        role: account.role || previous.role,
        office: account.office ?? previous.office,
        barangay: account.barangay ?? "",
        city: account.city ?? "",
        memberSince: account.createdAt || authUser.metadata?.creationTime || "",
        lastLogin: authUser.metadata?.lastSignInTime || "",
        updatedAt: account.updatedAt || "",
      }));
      if (account.notificationPreferences && typeof account.notificationPreferences === "object") {
        setPreferences((previous) => ({ ...previous, ...account.notificationPreferences }));
      }
    }, (error) => {
      console.error("Unable to read Firebase profile data:", error);
      setProfile((previous) => ({
        ...previous,
        fullName: authUser.displayName?.trim() || "BDRRMC Admin",
        email: authUser.email || "",
        phone: "",
        memberSince: authUser.metadata?.creationTime || "",
        lastLogin: authUser.metadata?.lastSignInTime || "",
      }));
    });

    return () => unsubscribe();
  }, [authUser]);
  const [preferences, setPreferences] = useState(() => {
    try {
      const saved = localStorage.getItem("slopesense-notifications");
      return saved ? JSON.parse(saved) : defaultPreferences;
    } catch {
      return defaultPreferences;
    }
  });
  const [currentDateTime, setCurrentDateTime] = useState(() => new Date());
  const [liveSensors, setLiveSensors] = useState({});
  const [hasPairedDevice, setHasPairedDevice] = useState(false);
  const [pairedDevices, setPairedDevices] = useState([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState("");
  const [sensorThresholds, setSensorThresholds] = useState(defaultSensorThresholds);
  const [liveNotificationCount, setLiveNotificationCount] = useState(0);
  const [sensorHistory, setSensorHistory] = useState({ soil: [], rain: [], tilt: [], vibration: [] });
  const [dashboardIncidentReports, setDashboardIncidentReports] = useState([]);
  const [highlightedReportId, setHighlightedReportId] = useState(null);
  const [userMap, setUserMap] = useState({});
  const [notifications, setNotifications] = useState(() => {
    try {
      const saved = localStorage.getItem("slopesense-app-notifications");
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });
  const [notificationPanelOpen, setNotificationPanelOpen] = useState(false);
  const getStoredLastSensorAlert = () => {
    try {
      return localStorage.getItem(LAST_SENSOR_ALERT_KEY) ?? null;
    } catch {
      return null;
    }
  };
  const lastAlertRef = useRef(getStoredLastSensorAlert());
  const sensorAlertActiveRef = useRef(Boolean(getStoredLastSensorAlert()));
  const previousIncidentIdsRef = useRef(new Set());

  useEffect(() => {
    if (!firebaseDatabase || !authUser?.uid) {
      setHasPairedDevice(false);
      return undefined;
    }

    return onValue(dbRef(firebaseDatabase, "monitoringDevices"), (snapshot) => {
      const devices = snapshot.val() ?? {};
      const nextPairedDevices = Object.values(devices).filter((device) => device?.pairingStatus === "paired" && (device?.pairedByUid === authUser.uid || device?.pairedByEmail === authUser.email));
      setPairedDevices(nextPairedDevices);
      setHasPairedDevice(nextPairedDevices.length > 0);
      setSelectedDeviceId((previous) => nextPairedDevices.some((device) => device.deviceId === previous) ? previous : (nextPairedDevices[0]?.deviceId || ""));
    }, () => { setPairedDevices([]); setHasPairedDevice(false); });
  }, [authUser]);

  useEffect(() => {
    if (!firebaseDatabase) return undefined;
    const configPath = selectedDeviceId ? `sensorConfig/${selectedDeviceId}` : "sensorConfig";
    return onValue(dbRef(firebaseDatabase, configPath), (snapshot) => {
      const value = snapshot.val() ?? {};
      setSensorThresholds({
        soilAdvisory: Number(value.soil?.advisory ?? defaultSensorThresholds.soilAdvisory), soilWarning: Number(value.soil?.warning ?? defaultSensorThresholds.soilWarning), soilEvacuation: Number(value.soil?.evacuation ?? defaultSensorThresholds.soilEvacuation),
        rainAdvisory: Number(value.rain?.advisory ?? defaultSensorThresholds.rainAdvisory), rainTrigger: Number(value.rain?.trigger ?? value.rain?.warning ?? defaultSensorThresholds.rainTrigger), rainEvacuation: Number(value.rain?.evacuation ?? defaultSensorThresholds.rainEvacuation),
        tiltAdvisory: Number(value.tilt?.advisory ?? defaultSensorThresholds.tiltAdvisory), tiltWarning: Number(value.tilt?.warning ?? defaultSensorThresholds.tiltWarning), tiltEvacuation: Number(value.tilt?.evacuation ?? defaultSensorThresholds.tiltEvacuation),
        vibrationAdvisory: Number(value.vibration?.advisory ?? defaultSensorThresholds.vibrationAdvisory), vibrationWarning: Number(value.vibration?.warning ?? defaultSensorThresholds.vibrationWarning), vibrationEvacuation: Number(value.vibration?.evacuation ?? defaultSensorThresholds.vibrationEvacuation),
      });
    });
  }, [selectedDeviceId]);

  const unreadNotifications = notifications.filter((notification) => !notification.read).length;

  const addNotification = useCallback((title, description, tone = "info", targetPage = "dashboard", reportId = null, createdAt = new Date().toISOString()) => {
    const cleanTitle = richTextToPlainText(title);
    const cleanDescription = cleanNotificationDescription(description);
    const isDuplicate = notifications.some(
      (notification) =>
        notification.title === cleanTitle &&
        notification.description === cleanDescription &&
        notification.targetPage === targetPage &&
        notification.reportId === reportId
    );

    if (isDuplicate) {
      return;
    }

    const item = {
      id: `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
      title: cleanTitle,
      description: cleanDescription,
      tone,
      targetPage,
      reportId,
      createdAt,
      read: false,
    };

    setNotifications((previous) => [item, ...previous].slice(0, 25));

    if (tone === "success") {
      toast.success(cleanTitle, { description: cleanDescription });
    } else if (tone === "warning") {
      toast.warning(cleanTitle, { description: cleanDescription });
    } else if (tone === "error") {
      toast.error(cleanTitle, { description: cleanDescription });
    } else {
      toast.info(cleanTitle, { description: cleanDescription });
    }
  }, [notifications]);

  const handleNotificationRead = (id) => {
    setNotifications((previous) =>
      previous.map((notification) =>
        notification.id === id ? { ...notification, read: true } : notification
      )
    );
  };

  const handleLogout = async () => {
    try {
      if (firebaseAuth) await signOut(firebaseAuth);
      localStorage.setItem("slopesense-explicit-logout", "true");
      setNotificationPanelOpen(false);
      setLogoutConfirmOpen(false);
      setPage("login");
    } catch (error) {
      toast.error("Unable to log out", {
        description: error?.message || "The Firebase session could not be closed. Please try again.",
      });
    }
  };

  useEffect(() => {
    localStorage.setItem("slopesense-notifications", JSON.stringify(preferences));
  }, [preferences]);

  useEffect(() => {
    if (notifications.length === 0) {
      localStorage.removeItem("slopesense-app-notifications");
      return;
    }
    localStorage.setItem("slopesense-app-notifications", JSON.stringify(notifications));
  }, [notifications]);

  useEffect(() => {
    const clockInterval = window.setInterval(() => setCurrentDateTime(new Date()), 1000);
    return () => window.clearInterval(clockInterval);
  }, []);

  useEffect(() => {
    if (!firebaseDatabase || !authUser) return undefined;

    const sensorRef = dbRef(firebaseDatabase, "sensors");
    const unsubscribe = onValue(sensorRef, (snapshot) => {
      const data = snapshot.val() ?? {};
      const findLatestSensor = (preferredIds, sensorTypes) => {
        if (!selectedDeviceId) return {};
        const selectedRoot = data[selectedDeviceId];
        const selectedLatest = selectedRoot?.latest ?? preferredIds.map((id) => selectedRoot?.[id]?.latest).find(Boolean);
        if (selectedLatest && (sensorTypes.length === 0 || sensorTypes.includes(String(selectedLatest.sensorType ?? "").toLowerCase()))) return selectedLatest;
        const matchingDevice = Object.entries(data).find(([id, device]) => {
          const latest = device?.latest ?? {};
          if (id !== selectedDeviceId && String(device?.deviceId ?? "") !== selectedDeviceId && String(latest.deviceId ?? "") !== selectedDeviceId) return false;
          return sensorTypes.includes(String(latest.sensorType ?? "").toLowerCase());
        });
        return matchingDevice?.[1]?.latest ?? {};
      };
      const soil = findLatestSensor(["soilSensor"], ["soilmoisture", "soil"]);
      const rain = findLatestSensor(["rainSensor", "slope-01"], ["rain"]);
      const tilt = findLatestSensor(["tiltSensor"], ["tilt"]);
      const vibration = findLatestSensor(["vibrationSensor"], ["vibration"]);

      if (![soil, rain, tilt, vibration].some((sensor) => Object.keys(sensor).length > 0)) {
        setLiveSensors({});
        setLiveNotificationCount(0);
        return;
      }

      const nextSensors = {
        soil: Object.keys(soil).length === 0 ? {} : {
          moisturePercent: hasNumericReading(soil.moisturePercent) ? Number(soil.moisturePercent) : null,
          rawValue: Number(soil.rawValue ?? 0),
          level: soil.level ?? "NORMAL",
          sensorType: soil.sensorType ?? "soilMoisture",
          updatedAt: getSensorTimestamp(soil),
          receivedAt: getSensorTimestamp(soil),
          lastSeenAt: getSensorTimestamp(soil) ? undefined : Date.now(),
        },
        rain: Object.keys(rain).length === 0 ? {} : {
          rawValue: Number(rain.rawValue ?? rain.rainRawValue ?? rain.value ?? 0),
          level: rain.level ?? "DRY",
          updatedAt: getSensorTimestamp(rain),
          receivedAt: getSensorTimestamp(rain),
          lastSeenAt: getSensorTimestamp(rain) ? undefined : Date.now(),
        },
        tilt: Object.keys(tilt).length === 0 ? {} : {
          tiltDetected: getDetectionState(tilt, ["tiltDetected", "detected", "value", "level", "status"]),
          level: tilt.level ?? (getDetectionState(tilt, ["tiltDetected", "detected", "value", "level", "status"]) ? "TILT DETECTED" : "STABLE"),
          sensorType: tilt.sensorType ?? "tilt",
          tiltChange: Number(tilt.tiltChange ?? tilt.changeX ?? tilt.changeY ?? 0),
          updatedAt: getSensorTimestamp(tilt),
          receivedAt: getSensorTimestamp(tilt),
          lastSeenAt: getSensorTimestamp(tilt) ? undefined : Date.now(),
        },
        vibration: Object.keys(vibration).length === 0 ? {} : {
          vibrationDetected: getDetectionState(vibration, ["vibrationDetected", "detected", "value", "level", "status"]),
          level: vibration.level ?? (getDetectionState(vibration, ["vibrationDetected", "detected", "value", "level", "status"]) ? "VIBRATION DETECTED" : "NORMAL"),
          sensorType: vibration.sensorType ?? "vibration",
          vibrationValue: Number(vibration.value ?? vibration.rawValue ?? 0),
          updatedAt: getSensorTimestamp(vibration),
          receivedAt: getSensorTimestamp(vibration),
          lastSeenAt: getSensorTimestamp(vibration) ? undefined : Date.now(),
        },
      };

      setLiveSensors(nextSensors);

      const soilTriggered = Object.keys(nextSensors.soil).length > 0 && hasNumericReading(nextSensors.soil.moisturePercent) && Number(nextSensors.soil.moisturePercent) >= 70;
      const rainTriggered = Object.keys(nextSensors.rain).length > 0 && (Number(nextSensors.rain.rawValue) > 0 || String(nextSensors.rain.level).toLowerCase() !== "dry");
      const tiltTriggered = Boolean(nextSensors.tilt.tiltDetected);
      const vibrationTriggered = Boolean(nextSensors.vibration.vibrationDetected);
      const alertCount = (soilTriggered ? 1 : 0) + (rainTriggered ? 1 : 0) + (tiltTriggered ? 1 : 0) + (vibrationTriggered ? 1 : 0);
      setLiveNotificationCount(alertCount);

      const alertMessage = [];
      if (soilTriggered) {
        alertMessage.push(`Soil moisture alert: ${nextSensors.soil.moisturePercent}%`);
      }
      if (rainTriggered) {
        alertMessage.push(`Rain sensor detected: ${nextSensors.rain.rawValue} ADC`);
      }
      if (tiltTriggered) {
        alertMessage.push("Tilt sensor detected movement");
      }
      if (vibrationTriggered) {
        alertMessage.push("Vibration sensor detected movement");
      }

      if (alertMessage.length > 0) {
        const message = alertMessage.join(" • ");
        if (!sensorAlertActiveRef.current) {
          sensorAlertActiveRef.current = true;
          lastAlertRef.current = message;
          try {
            localStorage.setItem(LAST_SENSOR_ALERT_KEY, message);
          } catch {
            // Ignore storage failures for guest/local-only state.
          }
          const activeDevice = pairedDevices.find((device) => device.deviceId === selectedDeviceId);
          const deviceDetails = `${activeDevice?.assignedLocation || "Deployment location unavailable"} (${selectedDeviceId || "Device ID unavailable"})`;
          addNotification("Sensor notification", `${message} • Device: ${deviceDetails}`, "warning", "alerts");
        }
      } else if (sensorAlertActiveRef.current) {
        sensorAlertActiveRef.current = false;
        lastAlertRef.current = null;
        try {
          localStorage.removeItem(LAST_SENSOR_ALERT_KEY);
        } catch {
          // Ignore storage failures for guest/local-only state.
        }
      }
    }, (error) => {
      console.error("Unable to read Firebase sensor data:", error);
      setLiveSensors({});
      setLiveNotificationCount(0);
      toast.error("Sensor connection unavailable", {
        description: "Firebase rejected the sensor data request. Check the deployed environment variables and Realtime Database read rules.",
      });
    });

    return () => unsubscribe();
  }, [addNotification, authUser, selectedDeviceId, pairedDevices]);

  useEffect(() => {
    if (!firebaseDatabase || !authUser) return undefined;

    const historyRef = dbRef(firebaseDatabase, "sensorHistory");
    const unsubscribe = onValue(historyRef, (snapshot) => {
      setSensorHistory(normalizeSensorHistory(snapshot.val() ?? {}));
    }, (error) => {
      console.error("Unable to read Firebase sensor history:", error);
      setSensorHistory({ soil: [], rain: [], tilt: [], vibration: [] });
    });

    return () => unsubscribe();
  }, [authUser]);

  useEffect(() => {
    if (!firebaseDatabase || !authUser) return undefined;

    const usersRef = dbRef(firebaseDatabase, "users");
    const usersUnsubscribe = onValue(usersRef, (snapshot) => {
      const value = snapshot.val() ?? {};
      setUserMap(
        Object.fromEntries(Object.entries(value).map(([uid, user]) => [uid, user?.displayName || user?.email || uid]))
      );
    });

    return () => usersUnsubscribe();
  }, [authUser]);

  useEffect(() => {
    if (!firebaseDatabase) return;

    const reportsRef = dbRef(firebaseDatabase, "incidentReports");
    const unsubscribe = onValue(reportsRef, (snapshot) => {
      const value = snapshot.val() ?? {};
      const reportIds = Object.keys(value);
      const dashboardReports = Object.entries(value)
        .map(([id, item]) => ({
          id,
          title: item?.incidentType || "Incident report",
          description: item?.description || "No description provided.",
          location: item?.location || "Location unavailable",
          status: item?.status || "Pending",
          timestamp: getReportTimestamp(item),
        }))
        .sort((a, b) => b.timestamp - a.timestamp);
      setDashboardIncidentReports(dashboardReports);
      const reportStatuses = Object.fromEntries(Object.entries(value).map(([id, item]) => [`#INC-${String(id).slice(0, 8).toUpperCase()}`, item?.status || "Pending"]));
      setNotifications((previous) => previous.map((notification) => {
        const status = notification.reportId ? reportStatuses[notification.reportId] : null;
        return status === "Resolved" || status === "Dismissed" ? { ...notification, read: true } : notification;
      }));
      const newReportIds = reportIds.filter((id) => !previousIncidentIdsRef.current.has(id));

      if (previousIncidentIdsRef.current.size > 0 && newReportIds.length > 0) {
        const title = newReportIds.length > 1 ? "New incident reports" : "New incident report";

        newReportIds.forEach((reportId) => {
          const item = value[reportId] ?? {};
          const type = item.incidentType || "Incident";
          const location = item.location || "Unknown location";
          const reporterName = item.residentId ? (userMap[item.residentId] || "Resident") : "Resident";
          const compactDescription = `${type} • ${location} • Reported by ${reporterName}`;
          const reportTimestamp = getReportTimestamp(item) || Date.now();
          addNotification(title, compactDescription, "success", "incidents", `#INC-${String(reportId).slice(0, 8).toUpperCase()}`, new Date(reportTimestamp).toISOString());
        });
      }

      previousIncidentIdsRef.current = new Set(reportIds);
    });

    return () => unsubscribe();
  }, [addNotification, userMap, authUser]);

  if (!authReady && page !== "reset-password") return <div className="grid min-h-screen place-items-center bg-white text-sm font-semibold text-[#006b37]">Loading secure session…</div>;
  if (authUser && !isAdmin && page !== "login" && page !== "forgot-password" && page !== "reset-password") return <div className="grid min-h-screen place-items-center bg-[#f6fbf7] p-6 text-center"><div className="max-w-md rounded-2xl bg-white p-8 shadow-sm"><h1 className="text-xl font-extrabold text-[#27352f]">Administrator access required</h1><p className="mt-2 text-sm text-[#64748b]">This web dashboard is restricted to authorized SlopeSense administrators.</p><button className="mt-5 rounded-lg bg-[#087442] px-4 py-2 text-sm font-bold text-white" onClick={() => signOut(firebaseAuth)}>Sign out</button></div></div>;
  if (page === "reset-password") return <ResetPasswordAction onBackToLogin={() => { window.history.replaceState({}, "", "/"); setPage("login"); }} />;
  if (page === "login") return <Login onEnter={() => { localStorage.removeItem("slopesense-explicit-logout"); setPage("dashboard"); }} onForgotPassword={() => setPage("forgot-password")} />;
  if (page === "forgot-password") return <ForgotPassword onBack={() => setPage("login")} />;
  const [title, subtitle] = pageMeta[page];
  const displayedLiveSensors = hasPairedDevice ? liveSensors : {};
  const displayedSensorHistory = hasPairedDevice ? sensorHistory : {};
  const sensorData = buildSensorData(displayedLiveSensors, sensorThresholds);
  const monitoringSensorData = buildMonitoringSensorData(displayedLiveSensors, sensorThresholds);
  const shouldShowAlertBadge = unreadNotifications > 0;
  const barangayLabel = profile.barangay?.trim()
    ? /^barangay\b/i.test(profile.barangay.trim())
      ? profile.barangay.trim()
      : `Barangay ${profile.barangay.trim()}`
    : "";
  const profileLocation = [barangayLabel, profile.city?.trim()].filter(Boolean).join(", ") || "Barangay location not set";
  const activeAlertDevice = pairedDevices.find((device) => device.deviceId === selectedDeviceId);
  const alertLocation = activeAlertDevice?.assignedLocation || profileLocation;
  const currentDateLabel = currentDateTime.toLocaleDateString("en-PH", {
    timeZone: "Asia/Manila",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  const currentTimeLabel = currentDateTime.toLocaleTimeString("en-PH", {
    timeZone: "Asia/Manila",
    hour: "numeric",
    minute: "2-digit",
  });
  return (
    <div className="min-h-screen bg-[#f7f9f7] text-[#27352f]">
      <div className="flex min-h-screen">
        <Sidebar
          page={page}
          setPage={setPage}
          open={sidebarOpen}
          setOpen={setSidebarOpen}
          onLogout={() => setLogoutConfirmOpen(true)}
        />
        <div className="min-w-0 flex-1">
          <header className="app-header sticky top-0 z-30 flex h-[76px] items-center justify-between px-4 sm:px-8">
            <div className="flex items-center gap-3 sm:gap-4">
              <button
                onClick={() => setSidebarOpen((open) => !open)}
                className="grid h-10 w-10 place-items-center rounded-lg text-[#111827] hover:bg-[#f3f4f6] hover:text-[#087442] transition"
                aria-label="Toggle sidebar"
              >
                <Menu size={24} strokeWidth={2.2} />
              </button>
              <div className="h-8 w-px bg-[#e5e7eb]" />
              <div className="flex items-center gap-3">
                <MapPin size={24} className="text-[#087442] shrink-0" strokeWidth={2.2} />
                <div className="leading-tight">
                  <div className="text-sm sm:text-base font-bold text-[#087442]">{profileLocation}</div>
                  <div className="text-xs text-[#64748b]">Slope Monitoring Station</div>
                </div>
              </div>
            </div>
            <div className="flex items-center gap-4 sm:gap-6">
              <div className="hidden lg:flex items-center gap-3">
                <div className="flex items-center gap-2 rounded-xl border border-[#e2e8f0] bg-white px-3.5 py-1.5 text-xs font-semibold text-[#334155] shadow-[0_1px_3px_rgba(0,0,0,0.04)]">
                  <CalendarDays size={15} className="text-[#475569]" />
                  <time dateTime={currentDateTime.toISOString()}>{currentDateLabel}</time>
                </div>
                <div className="flex items-center gap-2 rounded-xl border border-[#e2e8f0] bg-white px-3.5 py-1.5 text-xs font-semibold text-[#334155] shadow-[0_1px_3px_rgba(0,0,0,0.04)]">
                  <Clock size={15} className="text-[#475569]" />
                  <time dateTime={currentDateTime.toISOString()}>{currentTimeLabel}</time>
                </div>
              </div>
              <div className="relative">
                <button
                  onClick={() => setNotificationPanelOpen((previous) => !previous)}
                  className="relative flex items-center justify-center p-2 text-[#0f172a] hover:text-[#087442] hover:bg-[#f1f5f9] rounded-full transition"
                  aria-label="Notifications"
                >
                  <Bell size={24} strokeWidth={2.2} className="text-[#0f172a]" />
                  {shouldShowAlertBadge && (
                    <span className="absolute -top-0.5 -right-0.5 flex h-[19px] min-w-[19px] items-center justify-center rounded-full bg-[#ef4444] px-1 text-[11px] font-bold text-white shadow-sm ring-2 ring-white">
                      {unreadNotifications}
                    </span>
                  )}
                </button>

                {notificationPanelOpen && (
                  <div className="absolute right-0 top-12 z-50 w-[360px] rounded-2xl border border-[#e2e8f0] bg-white p-3 shadow-[0_18px_45px_rgba(15,23,42,0.15)]">
                    <div className="mb-2 flex items-center justify-between border-b border-[#edf2f7] pb-2">
                      <div className="text-sm font-extrabold text-[#0f172a]">Notifications</div>
                      <div className="flex items-center gap-3">
                        <button
                          type="button"
                          onClick={() => setNotifications((previous) => previous.map((item) => ({ ...item, read: true })))}
                          className="text-[11px] font-bold text-[#006b37]"
                        >
                          Mark all read
                        </button>
                        <button
                          type="button"
                          onClick={() => { localStorage.removeItem("slopesense-app-notifications"); setNotifications([]); }}
                          className="inline-flex items-center gap-1 text-[11px] font-bold text-[#b42318]"
                        >
                          <Trash2 size={12} />
                          Clear all
                        </button>
                      </div>
                    </div>

                    <div className="max-h-[320px] space-y-2 overflow-y-auto">
                      {notifications.length === 0 ? (
                        <div className="px-2 py-6 text-center text-xs text-[#64748b]">No notifications yet.</div>
                      ) : (
                        notifications.map((notification) => (
                          <button
                            key={notification.id}
                            type="button"
                            onClick={() => {
                              handleNotificationRead(notification.id);
                              if (notification.reportId) {
                                setHighlightedReportId(notification.reportId);
                                setPage(notification.targetPage || "incidents");
                                setNotificationPanelOpen(false);
                                setTimeout(() => {
                                  const row = document.getElementById(`report-row-${notification.reportId}`);
                                  if (row) {
                                    row.scrollIntoView({ behavior: "smooth", block: "center" });
                                  }
                                }, 180);
                              } else {
                                setPage(notification.targetPage || "dashboard");
                                setNotificationPanelOpen(false);
                              }
                            }}
                            className={`w-full rounded-xl border p-2.5 text-left transition ${
                              notification.read
                                ? "border-[#edf2f7] bg-[#f8fafc] opacity-75"
                                : "border-[#dbeafe] bg-[#eff6ff] font-bold"
                            }`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div>
                                <div className="text-xs font-extrabold text-[#0f172a]">{richTextToPlainText(notification.title)}</div>
                                <div className="mt-1 whitespace-pre-line text-[11px] leading-relaxed text-[#475569]">{cleanNotificationDescription(notification.description)}</div>
                              </div>
                              {!notification.read && (
                                <span className="mt-0.5 h-2.5 w-2.5 rounded-full bg-[#ef4444]" />
                              )}
                            </div>
                            <div className="mt-1.5 text-[10px] font-medium uppercase tracking-[0.08em] text-[#64748b]">
                              {new Date(notification.createdAt).toLocaleString("en-US", {
                                month: "short",
                                day: "numeric",
                                hour: "numeric",
                                minute: "2-digit",
                              })}
                            </div>
                          </button>
                        ))
                      )}
                    </div>
                  </div>
                )}
              </div>
              <div className="h-8 w-px bg-[#e5e7eb]" />
              <button
                onClick={() => setPage("profile")}
                className="flex items-center gap-3 text-left hover:opacity-85 transition"
              >
                <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-[#0f172a] text-white shadow-sm">
                  <UserRound size={20} />
                </span>
                <span className="hidden sm:block leading-tight">
                  <span className="block text-sm font-bold text-[#111827]">{profile.fullName || "BDRRMC Admin"}</span>
                  <span className="block text-xs text-[#64748b]">{profile.role || "Administrator"}</span>
                </span>
              </button>
            </div>
          </header>
          <main className="p-6 md:p-8">
            <AnimatePresence mode="wait">
              <motion.div
                key={page}
                initial={{ opacity: 0, y: 16, filter: "blur(4px)" }}
                animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
                exit={{ opacity: 0, y: -12, filter: "blur(4px)" }}
                transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
                className="min-h-[calc(100vh-160px)]"
              >
                <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
                  <div>
                    <h1 className="text-xl sm:text-2xl font-extrabold tracking-tight text-[#111827]">{title}</h1>
                    <p className="mt-1 text-xs text-[#64748b]">{subtitle}</p>
                  </div>
                  {page === "dashboard" && pairedDevices.length > 0 && (
                    <label className="group flex min-w-[235px] flex-col gap-1 rounded-xl border border-[#cfe3d5] bg-white px-3 py-2 shadow-sm transition focus-within:border-[#087442] focus-within:ring-2 focus-within:ring-[#087442]/10">
                      <span className="text-[0.62rem] font-extrabold uppercase tracking-[0.08em] text-[#64748b]">Current deployment</span>
                      <select aria-label="Current deployment" value={selectedDeviceId} onChange={(event) => setSelectedDeviceId(event.target.value)} className="w-full cursor-pointer appearance-none bg-transparent pr-5 text-xs font-extrabold text-[#087442] outline-none">
                        {pairedDevices.map((device) => <option key={device.deviceId} value={device.deviceId}>{`${device.assignedLocation || device.name || "Unassigned deployment"} (${device.deviceId})`}</option>)}
                      </select>
                    </label>
                  )}
                  {page === "sensors" && (
                    <button
                      onClick={() => setAlertSettingsOpen(true)}
                      className="inline-flex items-center gap-2 rounded-lg border border-[#dfe7e1] bg-white px-3.5 py-2 text-xs font-bold text-[#1f2937] shadow-sm transition hover:border-[#b9d8c5] hover:bg-[#f3f8f4]"
                    >
                      <Settings size={15} className="text-[#087442]" />
                      Sensor Settings
                    </button>
                  )}
                  {page === "announcements" && (
                    <button
                      type="button"
                      onClick={() => setAnnouncementFormOpen(true)}
                      className="rounded-lg bg-[#087442] px-4 py-2.5 text-xs font-bold text-white shadow-sm hover:bg-[#065e35] transition"
                    >
                      + New Announcement
                    </button>
                  )}
                </div>
                {page === "dashboard" && (
                  <DashboardOverview
                    setPage={setPage}
                    sensorData={sensorData}
                    hasPairedDevice={hasPairedDevice}
                    activeAlertCount={hasPairedDevice ? liveNotificationCount : 0}
                    liveAlerts={buildLiveAlertsFromSensors(displayedLiveSensors, alertLocation)}
                    incidentReports={dashboardIncidentReports}
                    pairedDevices={pairedDevices}
                    selectedDeviceId={selectedDeviceId}
                    onSelectDevice={setSelectedDeviceId}
                  />
                )}
                {page === "sensors" && (
                  <SensorsPage
                    currentUser={authUser}
                    monitoringSensorData={monitoringSensorData}
                    sensorHistory={displayedSensorHistory}
                    hasPairedDevice={hasPairedDevice}
                    selectedDeviceId={selectedDeviceId}
                    onSelectDeviceId={setSelectedDeviceId}
                  />
                )}
                {page === "alerts" && (
                  <SimplifiedAlertsPage
                    liveSensors={liveSensors}
                    profile={profile}
                    sensorHistory={sensorHistory}
                    setPage={setPage}
                    pairedDevices={pairedDevices}
                    selectedDeviceId={selectedDeviceId}
                    onSelectDeviceId={setSelectedDeviceId}
                  />
                )}
                {page === "incidents" && (
                  <IncidentReportsPage
                    highlightedReportId={highlightedReportId}
                    setHighlightedReportId={setHighlightedReportId}
                  />
                )}
                {page === "announcements" && (
                  <SafeAnnouncementsPage
                    announcementFormOpen={announcementFormOpen}
                    setAnnouncementFormOpen={setAnnouncementFormOpen}
                  />
                )}
                {page === "profile" && <ReferenceProfilePage profile={profile} setProfile={setProfile} preferences={preferences} setPreferences={setPreferences} currentUser={authUser} />}
              </motion.div>
            </AnimatePresence>
          </main>
        </div>
      </div>
      <SensorSettingsModal open={alertSettingsOpen} onClose={() => setAlertSettingsOpen(false)} pairedDevices={pairedDevices} selectedDeviceId={selectedDeviceId} />
      {logoutConfirmOpen && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-[#143a28]/35 px-4" role="presentation">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="logout-confirm-title"
            className="w-full max-w-sm rounded-xl border border-[#dfe7e1] bg-white p-6 shadow-[0_20px_50px_rgba(20,61,42,0.2)]"
          >
            <div className="flex items-start gap-3">
              <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-[#fff1d5] text-[#b87500]">
                <LogOut size={19} />
              </span>
              <div>
                <h2 id="logout-confirm-title" className="text-base font-extrabold text-[#1e293b]">Log out?</h2>
                <p className="mt-1 text-sm leading-5 text-[#64748b]">Are you sure you want to leave the dashboard?</p>
              </div>
            </div>
            <div className="mt-6 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setLogoutConfirmOpen(false)}
                className="rounded-lg border border-[#dfe7e1] bg-white px-4 py-2 text-xs font-bold text-[#334155] hover:bg-slate-50 transition"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleLogout}
                className="rounded-lg bg-[#dc2626] px-4 py-2 text-xs font-bold text-white hover:bg-[#b91c1c] transition"
              >
                Log out
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
