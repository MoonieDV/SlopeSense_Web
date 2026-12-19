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
  updateEmail,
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
import { get, onValue, push, ref as dbRef, remove, set, update } from "firebase/database";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { SectionPulseIcon } from "@/components/DashboardIcons";
import DotField from "@/components/DotField";
import { firebaseApp, firebaseAuth, firebaseDatabase } from "@/lib/firebase";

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

const defaultSensorThresholds = { soilAdvisory: 60, soilWarning: 75, soilEvacuation: 90, rainAdvisory: 30, rainTrigger: 60, rainEvacuation: 80, rainDryRaw: 0, rainWetRaw: 4095, tiltAdvisory: 2, tiltWarning: 5, tiltEvacuation: 10, vibrationAdvisory: 300, vibrationWarning: 600, vibrationEvacuation: 800, vibrationEnabled: true, vibrationAlertLevel: "CAUTION" };

const getThresholdState = (value, advisory, warning, evacuation) => value >= evacuation ? "DANGER" : value >= warning ? "WARNING" : value >= advisory ? "CAUTION" : "NORMAL";
const getRainState = (value, thresholds) => getThresholdState(value, thresholds.rainAdvisory, thresholds.rainTrigger, thresholds.rainEvacuation);
const getRainLabel = (state) => ({ NORMAL: "Dry", CAUTION: "Light rain", WARNING: "Moderate rain", DANGER: "Heavy rain" }[state] ?? "Dry");

const hasNumericReading = (value) =>
  value !== undefined && value !== null && value !== "" && Number.isFinite(Number(value));

const normalizeRainThreshold = (value, fallback) => {
  if (!hasNumericReading(value)) return fallback;
  const num = Number(value);
  if (num > 100) {
    return Math.max(0, Math.min(100, Math.round((num / (num > 1023 ? 4095 : 1023)) * 100)));
  }
  return Math.max(0, Math.min(100, num));
};

const getCalibratedSoilPercent = (soil = {}, thresholds = {}) => {
  if (
    hasNumericReading(soil.rawValue) &&
    hasNumericReading(thresholds.soilDryRaw) &&
    hasNumericReading(thresholds.soilWetRaw) &&
    Number(thresholds.soilDryRaw) !== Number(thresholds.soilWetRaw)
  ) {
    const raw = Number(soil.rawValue);
    const dry = Number(thresholds.soilDryRaw);
    const wet = Number(thresholds.soilWetRaw);
    return Math.round(Math.max(0, Math.min(100, ((raw - dry) / (wet - dry)) * 100)));
  }
  return hasNumericReading(soil.moisturePercent) ? Number(soil.moisturePercent) : null;
};

const getCalibratedRainPercent = (rain = {}, thresholds = {}) => {
  const rawCandidate = rain.rawValue ?? rain.rainRawValue ?? rain.value;
  if (hasNumericReading(rawCandidate)) {
    const raw = Number(rawCandidate);
    if (
      hasNumericReading(thresholds.rainDryRaw) &&
      hasNumericReading(thresholds.rainWetRaw) &&
      Number(thresholds.rainDryRaw) !== Number(thresholds.rainWetRaw)
    ) {
      const dry = Number(thresholds.rainDryRaw);
      const wet = Number(thresholds.rainWetRaw);
      return Math.round(Math.max(0, Math.min(100, ((raw - dry) / (wet - dry)) * 100)));
    }
    const directPct = rain.rainPercent ?? rain.wetnessPercent ?? rain.moisturePercent;
    if (hasNumericReading(directPct)) {
      return Math.round(Math.max(0, Math.min(100, Number(directPct))));
    }
    const maxAdc = raw > 1023 ? 4095 : 1023;
    return Math.round(Math.max(0, Math.min(100, (raw / maxAdc) * 100)));
  }
  const directPct = rain.rainPercent ?? rain.wetnessPercent ?? rain.moisturePercent;
  return hasNumericReading(directPct) ? Math.round(Math.max(0, Math.min(100, Number(directPct)))) : null;
};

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
  const soilMoisture = getCalibratedSoilPercent(soil, thresholds);
  const hasSoilReading = soilMoisture !== null;
  const rainPercent = getCalibratedRainPercent(rain, thresholds);
  const hasRainReading = rainPercent !== null;
  const soilState = hasSoilReading
    ? getThresholdState(soilMoisture, thresholds.soilAdvisory, thresholds.soilWarning, thresholds.soilEvacuation)
    : "OFFLINE";
  const rainState = hasRainReading ? getRainState(rainPercent, thresholds) : "OFFLINE";
  const soilWarning = hasSoilReading && soilState !== "NORMAL";
  const rainWarning = hasRainReading && rainState !== "NORMAL";
  const tiltDetected = getDetectionState(tilt, ["tiltDetected", "detected", "level", "value", "status"]);
  const vibrationEnabled = thresholds.vibrationEnabled !== false;
  const vibrationDetected = vibrationEnabled && getDetectionState(vibration, ["vibrationDetected", "detected", "level", "status", "value"]);
  const tiltState = tiltDetected ? "CAUTION" : "NORMAL";
  const vibrationState = vibrationDetected ? (thresholds.vibrationAlertLevel || "CAUTION") : "NORMAL";
  const soilOffline = isSensorOffline(soil) || !hasSoilReading;
  const rainOffline = isSensorOffline(rain) || !hasRainReading;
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
      reading: rainOffline ? "--" : `${rainPercent}%`,
      detail: rainOffline ? "Reading unavailable" : "Surface wetness level (%)",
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
  const soilMoisture = getCalibratedSoilPercent(soil, thresholds);
  const hasSoilReading = soilMoisture !== null;
  const rainPercent = getCalibratedRainPercent(rain, thresholds);
  const hasRainReading = rainPercent !== null;
  const soilState = hasSoilReading
    ? getThresholdState(soilMoisture, thresholds.soilAdvisory, thresholds.soilWarning, thresholds.soilEvacuation)
    : "OFFLINE";
  const rainState = hasRainReading ? getRainState(rainPercent, thresholds) : "OFFLINE";
  const soilWarning = hasSoilReading && soilState !== "NORMAL";
  const rainWarning = hasRainReading && rainState !== "NORMAL";
  const tiltDetected = getDetectionState(tilt, ["tiltDetected", "detected", "level", "value", "status"]);
  const vibrationEnabled = thresholds.vibrationEnabled !== false;
  const vibrationDetected = vibrationEnabled && getDetectionState(vibration, ["vibrationDetected", "detected", "level", "status", "value"]);
  const tiltState = tiltDetected ? "CAUTION" : "NORMAL";
  const vibrationState = vibrationDetected ? (thresholds.vibrationAlertLevel || "CAUTION") : "NORMAL";
  const soilOffline = isSensorOffline(soil) || !hasSoilReading;
  const rainOffline = isSensorOffline(rain) || !hasRainReading;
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
      code: "Wetness reading",
      value: rainOffline ? "—" : `${rainPercent}%`,
      detail: rainOffline ? "Reading unavailable" : `${getRainLabel(rainState)} (${rainPercent}%)`,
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

const pageMeta = {
  dashboard: ["Dashboard Overview", "Real-time overview of slope conditions and recent activities."],
  sensors: ["Sensor Monitoring", "Real-time monitoring of environmental conditions from slope monitoring sensors."],
  alerts: ["Alerts", "View important changes in monitored slope conditions."],
  incidents: ["Incident Reports", "View and manage all incident reports submitted by residents."],
  announcements: ["Safety Announcements", "Create, manage, and publish safety announcements to keep the community informed."],
  profile: ["Profile", "Manage your BDRRMC account and dashboard preferences."],
};

function Logo({ small = false, stacked = false, subtitle = "BDRRMC Dashboard" }) {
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
          {subtitle}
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
          {subtitle}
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
    report.id,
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
          <div key={row[5] || `${row[0]}-${index}`} className="flex min-h-[68px] items-center gap-3 py-3">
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

function MonitoringThresholdGuide({
  soilAdvisory = 60,
  soilWarning = 75,
  soilEvacuation = 90,
  rainAdvisory = 30,
  rainTrigger = 60,
  rainEvacuation = 80,
  tiltWarning = 5,
  vibrationEnabled = true,
  vibrationAlertLevel = "CAUTION",
}) {
  const groups = [
    {
      title: "Soil Moisture",
      icon: Droplet,
      ranges: [
        `Below ${soilAdvisory}% - Normal`,
        `${soilAdvisory}–${Math.max(soilAdvisory, soilWarning - 1)}% - Caution`,
        `${soilWarning}–${Math.max(soilWarning, soilEvacuation - 1)}% - Warning`,
        `${soilEvacuation}% or higher - Danger`,
      ],
    },
    {
      title: "Rainfall (0–100%)",
      icon: CloudRain,
      ranges: [
        `Below ${rainAdvisory}% - Dry / Normal`,
        `${rainAdvisory}–${Math.max(rainAdvisory, rainTrigger - 1)}% - Light / Caution`,
        `${rainTrigger}–${Math.max(rainTrigger, rainEvacuation - 1)}% - Moderate / Warning`,
        `${rainEvacuation}% or higher - Heavy / Danger`,
      ],
    },
    {
      title: "Tilt and Vibration",
      icon: Activity,
      ranges: [
        "Stable - No movement detected",
        `Tilt threshold - ${tiltWarning}° change`,
        vibrationEnabled
          ? `Vibration (SW-420) - 0 (Off) Normal · 1 (On) ${vibrationAlertLevel}`
          : "Vibration (SW-420) - Alerts disabled (Off)",
      ],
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
              {ranges.map((range) => (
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

const PUSH_CHARS = "-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz";

const decodeFirebasePushIdTimestamp = (key = "") => {
  if (typeof key !== "string" || key.length < 8 || key[0] !== "-") return 0;
  let timestamp = 0;
  for (let i = 0; i < 8; i += 1) {
    const idx = PUSH_CHARS.indexOf(key[i]);
    if (idx === -1) return 0;
    timestamp = timestamp * 64 + idx;
  }
  return timestamp >= Date.UTC(2020, 0, 1) && timestamp <= Date.now() + 7 * 24 * 60 * 60 * 1000 ? timestamp : 0;
};

const getHistoryTimestamp = (record = {}, recordKey = "") => {
  for (const raw of [record.timestamp, record.createdAt, record.recordedAt, record.updatedAt, record.receivedAt, record.time, record.ts]) {
    if (raw === undefined || raw === null || raw === "") continue;
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric > 0) {
      const timestamp = numeric < 1e12 ? numeric * 1000 : numeric;
      if (timestamp >= Date.UTC(2020, 0, 1)) return timestamp;
      continue;
    }
    const parsed = Date.parse(String(raw));
    if (Number.isFinite(parsed) && parsed >= Date.UTC(2020, 0, 1)) return parsed;
  }
  return decodeFirebasePushIdTimestamp(recordKey || record._pushKey || "");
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

const getHistoryValue = (type, record = {}, thresholds = defaultSensorThresholds) => {
  if (type === "soil") return getCalibratedSoilPercent(record, thresholds) ?? Number(record.value ?? 0);
  if (type === "rain") return getCalibratedRainPercent(record, thresholds) ?? 0;
  if (type === "tilt") {
    const angleCandidate = record.tiltChange ?? record.angle ?? record.tiltAngle ?? record.changeX ?? record.changeY;
    if (hasNumericReading(angleCandidate)) {
      return Number(Math.abs(Number(angleCandidate)).toFixed(1));
    }
    if (hasNumericReading(record.value) && Number(record.value) > 1) {
      return Number(Math.abs(Number(record.value)).toFixed(1));
    }
    return getDetectionState(record, ["tiltDetected", "detected", "level", "status", "value"])
      ? Number(thresholds.tiltWarning ?? 5)
      : 0;
  }
  if (
    record.vibrationDetected === undefined &&
    record.detected === undefined &&
    record.level === undefined &&
    record.status === undefined &&
    hasNumericReading(record.value) &&
    Number(record.value) > 1
  ) {
    return Number(record.value) >= Number(thresholds.vibrationAdvisory ?? 300) ? 1 : 0;
  }
  return getDetectionState(record, ["vibrationDetected", "detected", "level", "status", "value"]) ? 1 : 0;
};

const inferSensorTypeFromRecord = (record = {}) => {
  const rawType = String(record.sensorType ?? record.type ?? "").toLowerCase();
  if (rawType.includes("soil")) return "soil";
  if (rawType.includes("rain")) return "rain";
  if (rawType.includes("tilt")) return "tilt";
  if (rawType.includes("vib")) return "vibration";
  if (record.moisturePercent !== undefined || record.soilMoisturePercent !== undefined) return "soil";
  if (record.rainRawValue !== undefined || record.rawValue !== undefined) return "rain";
  if (record.tiltDetected !== undefined || record.tiltChange !== undefined) return "tilt";
  if (record.vibrationDetected !== undefined) return "vibration";
  return null;
};

const aliasToSensorType = Object.fromEntries(
  Object.entries(historyTypeAliases).flatMap(([type, aliases]) =>
    aliases.map((alias) => [alias.toLowerCase(), type])
  )
);

const normalizeSensorHistory = (value = {}) => {
  const sourceByType = { soil: [], rain: [], tilt: [], vibration: [] };

  const addEntry = (type, record, pushKey, fallbackDeviceId) => {
    if (!type || !record || typeof record !== "object") return;
    const timestamp = getHistoryTimestamp(record, pushKey);
    if (timestamp <= 0) return;
    sourceByType[type].push({
      ...record,
      timestamp,
      deviceId: record.deviceId || fallbackDeviceId || "",
    });
  };

  const addRecordsFromBucket = (type, source, fallbackDeviceId) => {
    if (!source || typeof source !== "object") return;
    const recordsSource = source.history ?? source.readings ?? source;
    if (Array.isArray(recordsSource)) {
      recordsSource.forEach((record, index) => addEntry(type, record, String(index), fallbackDeviceId));
      return;
    }
    if (inferSensorTypeFromRecord(recordsSource) === type && getHistoryTimestamp(recordsSource) > 0) {
      addEntry(type, recordsSource, "", fallbackDeviceId);
      return;
    }
    for (const [key, entry] of Object.entries(recordsSource)) {
      addEntry(type, entry, key, fallbackDeviceId);
    }
  };

  for (const [topKey, topValue] of Object.entries(value || {})) {
    if (!topValue || typeof topValue !== "object") continue;
    const directType = aliasToSensorType[topKey.toLowerCase()];
    if (directType) {
      addRecordsFromBucket(directType, topValue, "");
      continue;
    }
    const deviceId = topKey;
    for (const [childKey, childValue] of Object.entries(topValue)) {
      if (!childValue || typeof childValue !== "object") continue;
      const childType = aliasToSensorType[childKey.toLowerCase()];
      if (childType) {
        addRecordsFromBucket(childType, childValue, deviceId);
      } else {
        const inferredType = inferSensorTypeFromRecord(childValue);
        if (inferredType) {
          addEntry(inferredType, childValue, childKey, deviceId);
        }
      }
    }
  }

  return Object.fromEntries(
    Object.keys(historyTypeAliases).map((type) => [
      type,
      sourceByType[type].sort((a, b) => getHistoryTimestamp(a) - getHistoryTimestamp(b)),
    ])
  );
};

const filterHistoryForDevice = (history = {}, selectedDeviceId = "", allowSingleDeviceFallback = false) => {
  if (!selectedDeviceId) return history;
  const hasExactMatch = Object.keys(historyTypeAliases).some((type) =>
    (history[type] ?? []).some((record) => record.deviceId === selectedDeviceId)
  );
  if (!hasExactMatch && allowSingleDeviceFallback) {
    return history;
  }
  return Object.fromEntries(
    Object.keys(historyTypeAliases).map((type) => [
      type,
      (history[type] ?? []).filter(
        (record) => !record.deviceId || record.deviceId === selectedDeviceId
      ),
    ])
  );
};

const mergeSensorHistories = (stored = {}, live = {}) =>
  Object.fromEntries(
    Object.keys(historyTypeAliases).map((type) => {
      const combined = [...(stored[type] ?? []), ...(live[type] ?? [])];
      const seen = new Set();
      const deduped = [];
      for (const record of combined) {
        const ts = getHistoryTimestamp(record);
        if (!ts) continue;
        const key = `${record.deviceId || ""}|${ts}|${getHistoryValue(type, record)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        deduped.push(record);
      }
      deduped.sort((a, b) => getHistoryTimestamp(a) - getHistoryTimestamp(b));
      return [type, deduped];
    })
  );

function ReferenceChart({ type, records = [], thresholds = defaultSensorThresholds, liveSensor = null }) {
  const isVibration = type === "vibration";
  const values = useMemo(() => {
    const mapped = records
      .map((record) => ({
        timestamp: getHistoryTimestamp(record),
        value: getHistoryValue(type, record, thresholds),
      }))
      .filter((item) => item.timestamp > 0)
      .slice(-80);

    if (!isVibration) {
      return mapped.map((item, idx) => ({ ...item, idx }));
    }

    const withBaseline = [];
    for (let i = 0; i < mapped.length; i += 1) {
      const curr = mapped[i];
      const prev = withBaseline.at(-1);
      if (prev && prev.value === 1 && curr.value === 1 && curr.timestamp - prev.timestamp > 10000) {
        withBaseline.push({ timestamp: prev.timestamp + 1000, value: 0 });
        withBaseline.push({ timestamp: curr.timestamp - 1000, value: 0 });
      }
      withBaseline.push(curr);
    }

    if (liveSensor && Object.keys(liveSensor).length > 0 && !isSensorOffline(liveSensor)) {
      const liveVal = liveSensor.vibrationDetected ? 1 : 0;
      if (withBaseline.length > 0 || liveVal === 1) {
        const liveTs = Math.max(
          getSensorTimestamp(liveSensor) || Number(liveSensor.lastSeenAt) || Date.now(),
          (withBaseline.at(-1)?.timestamp ?? 0) + 1000
        );
        if (withBaseline.length === 0 || withBaseline.at(-1).value !== liveVal || liveTs - withBaseline.at(-1).timestamp > 5000) {
          withBaseline.push({ timestamp: liveTs, value: liveVal });
        }
      }
    }

    return withBaseline.slice(-80).map((item, idx) => ({ ...item, idx }));
  }, [records, type, thresholds, isVibration, liveSensor]);

  const maxDataValue = values.reduce((max, item) => Math.max(max, item.value), 0);
  const tiltMax = Math.max(15, Number(thresholds.tiltEvacuation || 10), Math.ceil(maxDataValue * 1.2));
  const tiltMid = Math.round(tiltMax / 2);

  const config = {
    soil: {
      title: "Soil Moisture Trend",
      label: "Moisture (%)",
      color: "#0e7b42",
      max: 100,
      ticks: [0, 50, 100],
      formatY: (val) => `${val}%`,
      formatVal: (val) => `${val}%`,
    },
    rain: {
      title: "Rainfall History",
      label: "Wetness (%)",
      color: "#1e6cd8",
      max: 100,
      ticks: [0, 50, 100],
      formatY: (val) => `${val}%`,
      formatVal: (val) => `${val}%`,
    },
    tilt: {
      title: "Slope Movement",
      label: "Tilt Angle (°)",
      color: "#7c3aed",
      max: tiltMax,
      ticks: [0, tiltMid, tiltMax],
      formatY: (val) => `${val}°`,
      formatVal: (val) => `${Number(Number(val).toFixed(1))}°`,
    },
    vibration: {
      title: "Ground Vibration Events",
      label: "0 = Stable · 1 = Detected",
      color: "#dc2626",
      max: 1,
      ticks: [0, 1],
      formatY: (val) => (val >= 1 ? "1" : "0"),
      formatVal: (val) => (val >= 1 ? "1 (Detected)" : "0 (Stable)"),
    },
  }[type];

  const start = values[0]?.timestamp ?? 0;
  const end = values.at(-1)?.timestamp ?? start;
  const span = Math.max(end - start, 1);
  const multiDay = span > 24 * 60 * 60 * 1000;
  const latest = values.at(-1);

  const formatAxisTime = (ts) =>
    multiDay
      ? new Date(ts).toLocaleDateString([], { month: "short", day: "numeric" })
      : new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

  return (
    <div className="dashboard-card flex min-h-[260px] min-w-0 flex-col p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-sm font-bold text-[#27352f]">{config.title}</div>
          <div className="mt-1 flex items-center gap-1.5 text-xs text-[#64748b]">
            <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: config.color }} />
            <span className="truncate">{config.label}</span>
          </div>
        </div>
        {latest && (
          <span
            className="shrink-0 rounded-md px-2 py-0.5 text-[11px] font-bold"
            style={{ backgroundColor: `${config.color}14`, color: config.color }}
          >
            {config.formatVal(latest.value)}
          </span>
        )}
      </div>

      {values.length === 0 ? (
        <div className="mt-4 flex flex-1 items-center justify-center rounded-lg border border-dashed border-[#d7e1da] bg-[#f8fbf9] px-4 text-center text-xs leading-5 text-[#64748b]">
          No timestamped Firebase history for this period.
        </div>
      ) : (
        <div className="mt-3 h-[175px] w-full min-w-0">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={values} margin={{ top: 8, right: 10, left: -8, bottom: 2 }}>
              <defs>
                <linearGradient id={`chart-grad-${type}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor={config.color} stopOpacity={0.22} />
                  <stop offset="95%" stopColor={config.color} stopOpacity={0.02} />
                </linearGradient>
              </defs>
              <CartesianGrid stroke="#edf2ee" strokeDasharray="3 3" vertical={false} />
              <XAxis
                dataKey="idx"
                tickFormatter={(idx) => {
                  const ts = values[Number(idx)]?.timestamp;
                  return ts ? formatAxisTime(ts) : "";
                }}
                tick={{ fontSize: 10, fill: "#718078" }}
                axisLine={{ stroke: "#e2e8e4" }}
                tickLine={false}
                minTickGap={28}
              />
              <YAxis
                domain={[0, config.max]}
                ticks={config.ticks}
                tickFormatter={config.formatY}
                tick={{ fontSize: 10, fill: "#718078" }}
                axisLine={false}
                tickLine={false}
                width={isVibration ? 28 : 42}
              />
              <Tooltip
                labelFormatter={(idx) => {
                  const ts = values[Number(idx)]?.timestamp;
                  if (!ts) return "";
                  return new Date(Number(ts)).toLocaleString([], {
                    month: "short",
                    day: "numeric",
                    hour: "numeric",
                    minute: "2-digit",
                    second: "2-digit",
                  });
                }}
                formatter={(val) => [config.formatVal(Number(val)), config.label]}
                contentStyle={{
                  borderRadius: "10px",
                  border: "1px solid #dfe7e1",
                  fontSize: "11px",
                  boxShadow: "0 8px 20px rgba(15, 23, 42, 0.08)",
                }}
              />
              <Area
                type="monotone"
                dataKey="value"
                stroke={config.color}
                strokeWidth={2.2}
                fill={`url(#chart-grad-${type})`}
                dot={values.length <= 16 ? { r: 2.5, fill: config.color, strokeWidth: 1.5, stroke: "#ffffff" } : false}
                activeDot={{ r: 4.5, fill: config.color, stroke: "#ffffff", strokeWidth: 2 }}
                isAnimationActive={false}
              />
            </AreaChart>
          </ResponsiveContainer>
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

const mapRecordedStatus = (record = {}) => {
  const raw = String(record.status ?? record.level ?? record.condition ?? "").trim().toUpperCase();
  if (!raw) return null;
  if (["DANGER", "CRITICAL", "EVACUATION", "HEAVY", "HEAVY RAIN"].includes(raw)) return "DANGER";
  if (["WARNING", "HIGH", "MODERATE", "MODERATE RAIN"].includes(raw)) return "WARNING";
  if (["CAUTION", "ADVISORY", "ELEVATED", "LIGHT", "LIGHT RAIN"].includes(raw)) return "CAUTION";
  return null;
};

const buildEnvironmentalEvents = (history = {}, thresholds = defaultSensorThresholds) => {
  const events = [];
  const addTransitions = (type, classify, label, reading) => {
    let previous = null;
    (history[type] ?? []).forEach((record) => {
      const value = getHistoryValue(type, record, thresholds);
      const classified = classify(value, thresholds);
      const computedStatus = ["Danger", "Heavy"].includes(classified)
        ? "DANGER"
        : ["Warning", "Moderate"].includes(classified)
          ? "WARNING"
          : ["Caution", "Light"].includes(classified)
            ? "CAUTION"
            : "NORMAL";
      const recordedStatus = mapRecordedStatus(record);
      const status = recordedStatus || computedStatus;
      if (status === "NORMAL") {
        previous = classified;
        return;
      }
      const displayLevel = recordedStatus
        ? ({ DANGER: type === "rain" ? "Heavy" : "Danger", WARNING: type === "rain" ? "Moderate" : "Warning", CAUTION: type === "rain" ? "Light" : "Caution" }[recordedStatus] || classified)
        : classified;
      const changed = previous !== null && displayLevel !== previous;
      events.push({
        timestamp: getHistoryTimestamp(record),
        event: changed ? `${label} changed from ${previous} to ${displayLevel}` : `${label} exceeded normal threshold`,
        reading: reading(value, displayLevel),
        status,
      });
      previous = displayLevel;
    });
  };

  addTransitions("soil", soilClassification, "Soil moisture", (value, status) => `${value}% · ${status}`);
  addTransitions("rain", rainClassification, "Rainfall", (value, status) => `${value}% · ${status}`);

  ["tilt", "vibration"].forEach((type) => {
    let previouslyDetected = false;
    (history[type] ?? []).forEach((record) => {
      const val = getHistoryValue(type, record, thresholds);
      const detected = type === "tilt"
        ? (val >= Number(thresholds.tiltAdvisory ?? 2) || getDetectionState(record, ["tiltDetected", "detected", "level", "status"]))
        : val === 1;
      if (detected && !previouslyDetected) {
        events.push({
          timestamp: getHistoryTimestamp(record),
          event: type === "tilt" ? "Slope movement detected" : "Ground vibration detected",
          reading: type === "tilt" && val > 0 ? `${val}° · Detected` : "1 (Detected)",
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
  const [selectedDevice, setSelectedDevice] = useState(null);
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
  const removeQr = async (device) => { if (!window.confirm(`Remove the pairing and QR for ${device.assignedLocation || device.deviceId}? Historical readings will be preserved.`)) return; try { const clearedDevice = { ...device, pairingStatus: "unpaired", assignedLocation: null, wifiSsid: null, wifiPassword: null, pairingQrPayload: null, qrRemovedAt: Date.now(), pairedByUid: null, pairedByEmail: null, unpairedAt: Date.now() }; devicesRef.current[device.deviceId] = clearedDevice; setDevices((current) => ({ ...current, [device.deviceId]: clearedDevice })); await update(dbRef(firebaseDatabase, `monitoringDevices/${device.deviceId}`), { pairingStatus: "unpaired", assignedLocation: null, wifiSsid: null, wifiPassword: null, pairingQrPayload: null, qrRemovedAt: Date.now(), pairedByUid: null, pairedByEmail: null, unpairedAt: Date.now() }); toast.success("Pairing and QR removed; device is ready for a fresh pair"); } catch (error) { toast.error(error.message || "Unable to remove the pairing."); } };
  const qrUrl = (device) => `https://quickchart.io/qr?size=800&margin=2&text=${encodeURIComponent(device.pairingQrPayload || JSON.stringify({ type: "slopesense-device", deviceId: device.deviceId, name: device.name || "ESP32 Monitoring Device", sensorTypes: device.sensorTypes || [] }))}`;
  const downloadQr = async (device) => { try { const response = await fetch(qrUrl(device)); if (!response.ok) throw new Error("Unable to download the QR code."); const blob = await response.blob(); const link = document.createElement("a"); link.href = URL.createObjectURL(blob); link.download = `${device.deviceId}-pairing-qr.png`; document.body.appendChild(link); link.click(); link.remove(); window.setTimeout(() => URL.revokeObjectURL(link.href), 1000); } catch (error) { toast.error(error.message || "Unable to download the QR code."); } };
  const printQr = (device) => { const printWindow = window.open("", "_blank", "noopener,noreferrer,width=700,height=800"); if (!printWindow) return toast.error("Allow pop-ups to preview the QR code."); const imageUrl = qrUrl(device); printWindow.document.write(`<html><head><title>${device.deviceId} Pairing QR</title><style>body{font-family:Arial,sans-serif;text-align:center;padding:32px;color:#27352f}main{max-width:560px;margin:0 auto}img{display:block;width:420px;max-width:90vw;margin:24px auto}h1{font-size:22px}p{font-family:monospace;color:#52635a}.actions{display:flex;justify-content:center;gap:12px;margin-top:24px}button{border:0;border-radius:8px;background:#087442;color:#fff;cursor:pointer;font-weight:700;padding:12px 20px}button.secondary{background:#e8f2eb;color:#087442}@media print{.actions{display:none}body{padding:0}}</style></head><body><main><h1>SlopeSense ESP32 Pairing</h1><p>${device.deviceId}</p><img src="${imageUrl}" alt="Pairing QR code for ${device.deviceId}" /><div class="actions"><button onclick="window.print()">Print QR</button><button class="secondary" onclick="window.close()">Close Preview</button></div></main></body></html>`); printWindow.document.close(); };
  return <section className="dashboard-card p-5 sm:p-6">
    <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#edf0ed] pb-4"><div><h2 className="dashboard-section-title">ESP32 Monitoring Devices</h2><p className="mt-1 text-xs text-[#64748b]">Each device reports the sensors that are actually connected to it.</p></div></div>
    {visibleDevices.filter((device) => device.pairingQrPayload).length > 0 && <div className="mt-5 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">{visibleDevices.filter((device) => device.pairingQrPayload).map((device) => <div key={`qr-${device.deviceId}`} className="rounded-xl border border-[#b9d8c5] bg-[#f6fbf7] p-4"><div className="text-xs font-bold text-[#087442]">{device.assignedLocation || "Assigned deployment"}</div><div className="mt-1 font-mono text-sm font-extrabold text-[#27352f]">{device.deviceId}</div><button type="button" onClick={() => { setSelectedDevice(device); onSelectDevice?.(device); }} className="mt-3 block w-full rounded-lg bg-white p-3 transition hover:ring-2 hover:ring-[#087442]/30"><img className="mx-auto aspect-square w-full max-w-[240px]" alt={`Device information QR code for ${device.assignedLocation || device.deviceId}`} src={qrUrl(device)} /><span className="mt-2 block text-[10px] font-bold text-[#087442]">View deployment readings</span></button><p className="mt-2 text-center text-[10px] text-[#64748b]">Device information QR · SSID: {device.wifiSsid || "configured"}</p><div className="mt-3 grid grid-cols-2 gap-2"><button type="button" onClick={() => downloadQr(device)} className="rounded-lg border border-[#b9d8c5] bg-white px-3 py-2 text-xs font-bold text-[#087442]">Download QR</button><button type="button" onClick={() => printQr(device)} className="rounded-lg bg-[#087442] px-3 py-2 text-xs font-bold text-white">Print QR</button></div><button type="button" onClick={() => removeQr(device)} className="mt-2 w-full rounded-lg border border-[#f1c4bd] bg-white px-3 py-2 text-xs font-bold text-[#b42318] transition hover:bg-[#fff4f2]">Remove Pairing & QR</button></div>)}</div>}
  </section>;
}

function SensorsPage({ monitoringSensorData = [], sensorHistory = {}, currentUser, hasPairedDevice = false, selectedDeviceId = "", onSelectDeviceId, liveSensors = {} }) {
  const [selectedDevice, setSelectedDevice] = useState(null);
  const [sensorConfig, setSensorConfig] = useState(defaultSensorThresholds);
  useEffect(() => {
    if (!firebaseDatabase) return undefined;
    const configPath = selectedDeviceId ? `sensorConfig/${selectedDeviceId}` : "sensorConfig";
    return onValue(dbRef(firebaseDatabase, configPath), (snapshot) => {
      const value = snapshot.val() ?? {};
      setSensorConfig({
        soilAdvisory: Number(value.soil?.advisory ?? defaultSensorThresholds.soilAdvisory),
        soilWarning: Number(value.soil?.warning ?? defaultSensorThresholds.soilWarning),
        soilEvacuation: Number(value.soil?.evacuation ?? defaultSensorThresholds.soilEvacuation),
        soilDryRaw: hasNumericReading(value.soil?.dryRaw) ? Number(value.soil.dryRaw) : undefined,
        soilWetRaw: hasNumericReading(value.soil?.wetRaw) ? Number(value.soil.wetRaw) : undefined,
        rainAdvisory: normalizeRainThreshold(value.rain?.advisory, defaultSensorThresholds.rainAdvisory),
        rainTrigger: normalizeRainThreshold(value.rain?.warning ?? value.rain?.trigger, defaultSensorThresholds.rainTrigger),
        rainEvacuation: normalizeRainThreshold(value.rain?.evacuation, defaultSensorThresholds.rainEvacuation),
        rainDryRaw: hasNumericReading(value.rain?.dryRaw) ? Number(value.rain.dryRaw) : defaultSensorThresholds.rainDryRaw,
        rainWetRaw: hasNumericReading(value.rain?.wetRaw) ? Number(value.rain.wetRaw) : defaultSensorThresholds.rainWetRaw,
        tiltAdvisory: Number(value.tilt?.advisory ?? defaultSensorThresholds.tiltAdvisory),
        tiltWarning: Number(value.tilt?.warning ?? defaultSensorThresholds.tiltWarning),
        tiltEvacuation: Number(value.tilt?.evacuation ?? defaultSensorThresholds.tiltEvacuation),
        vibrationAdvisory: Number(value.vibration?.advisory ?? defaultSensorThresholds.vibrationAdvisory),
        vibrationWarning: Number(value.vibration?.warning ?? defaultSensorThresholds.vibrationWarning),
        vibrationEvacuation: Number(value.vibration?.evacuation ?? defaultSensorThresholds.vibrationEvacuation),
        vibrationEnabled: value.vibration?.enabled !== false,
        vibrationAlertLevel: value.vibration?.alertLevel ?? defaultSensorThresholds.vibrationAlertLevel,
        sensitivity: value.sensitivity ?? "medium",
      });
    });
  }, [selectedDeviceId]);
  const [environmentHistoryPage, setEnvironmentHistoryPage] = useState(1);
  const environmentHistoryPageSize = 8;
  const deviceScopedHistory = sensorHistory;
  const hasConnectedSensor = Object.values(liveSensors).some(
    (sensor) => sensor && Object.keys(sensor).length > 0,
  );
  const historyForDisplay = deviceScopedHistory;
  const storedEnvironmentalEvents = buildEnvironmentalEvents(deviceScopedHistory, sensorConfig);
  const environmentalEvents = !hasPairedDevice ? [] : storedEnvironmentalEvents;
  const environmentHistoryPageCount = Math.max(1, Math.ceil(environmentalEvents.length / environmentHistoryPageSize));
  const visibleEnvironmentalEvents = environmentalEvents.slice(
    (environmentHistoryPage - 1) * environmentHistoryPageSize,
    environmentHistoryPage * environmentHistoryPageSize,
  );
  useEffect(() => {
    setEnvironmentHistoryPage(1);
  }, [selectedDeviceId]);

  useEffect(() => {
    setEnvironmentHistoryPage((page) => Math.min(page, environmentHistoryPageCount));
  }, [environmentHistoryPageCount]);

  return (
    <div className="space-y-6">
      <DeviceManagement currentUser={currentUser} monitoringSensorData={monitoringSensorData} onSelectDevice={(device) => { setSelectedDevice(device); onSelectDeviceId?.(device?.deviceId || ""); window.setTimeout(() => document.getElementById("grouped-device-readings")?.scrollIntoView({ behavior: "smooth", block: "start" }), 0); }} />
      {!hasPairedDevice && <div className="rounded-xl border border-dashed border-[#b9d8c5] bg-[#f6fbf7] p-6 text-center text-sm text-[#526057]">No sensor device is paired to this account yet. Pair an ESP32 device above using its QR code to enable sensor readings.</div>}
      {hasPairedDevice && !hasConnectedSensor && <div className="rounded-xl border border-dashed border-[#d8e2dc] bg-[#f8fbf9] p-8 text-center"><div className="text-sm font-extrabold text-[#27352f]">No sensor connected</div><p className="mt-1 text-xs text-[#64748b]">This ESP32 device has not reported any connected sensors.</p></div>}
      {hasConnectedSensor && <div className="grid gap-4 sm:grid-cols-2 md:grid-cols-4">
        {selectedDevice && hasPairedDevice && <div id="grouped-device-readings" className="dashboard-card col-span-full flex flex-wrap items-center justify-between gap-3 border-[#b9d8c5] bg-[#f6fbf7] p-4"><div><div className="text-[0.68rem] font-bold uppercase tracking-[0.08em] text-[#087442]">Selected ESP32 sensor group</div><div className="mt-1 font-mono text-sm font-extrabold text-[#27352f]">{selectedDevice.deviceId}</div><div className="mt-1 text-xs text-[#64748b]">The four readings and history below belong to this device.</div></div><button type="button" onClick={() => setSelectedDevice(null)} className="rounded-lg p-2 text-[#64748b] hover:bg-white" aria-label="Clear selected device"><X size={18} /></button></div>}
        {monitoringSensorData.map((sensor) => (
          <MonitoringSensorCard key={sensor.name} sensor={sensor} />
        ))}
      </div>}

      {hasPairedDevice && hasConnectedSensor && <section className="dashboard-card p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#edf0ed] pb-4">
          <div>
            <h2 className="dashboard-section-title">
              Sensor Reading History
            </h2>
            <p className="mt-1 text-xs text-[#64748b]">{selectedDevice ? `Readings for ${selectedDevice.deviceId} and its four grouped sensors.` : "Timestamped sensor readings from Firebase."}</p>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 pt-6 sm:grid-cols-2 lg:grid-cols-4">
          {["soil", "rain", "tilt", "vibration"].map((type) => (
            <ReferenceChart
              key={type}
              type={type}
              records={historyForDisplay[type]}
              thresholds={sensorConfig}
              liveSensor={liveSensors?.[type]}
            />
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
                ) : visibleEnvironmentalEvents.map((row, index) => (
                  <tr key={`${row.timestamp}-${row.event}-${index}`} className={`text-xs text-[#475569] hover:bg-[#f8fbf9] ${row.isFallback ? "bg-[#fffdf5]" : ""}`}>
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

function buildLiveAlertsFromSensors(liveSensors = {}, location = "Monitoring location unavailable", thresholds = defaultSensorThresholds) {
  if (!Object.values(liveSensors).some((sensor) => sensor && Object.keys(sensor).length > 0)) {
    return [];
  }

  const soil = liveSensors.soil ?? {};
  const rain = liveSensors.rain ?? {};
  const tilt = liveSensors.tilt ?? {};
  const vibration = liveSensors.vibration ?? {};
  const calibratedSoil = getCalibratedSoilPercent(soil, thresholds);
  const hasSoilReading = calibratedSoil !== null;
  const soilMoisture = hasSoilReading ? calibratedSoil : 0;
  const rainPercent = getCalibratedRainPercent(rain, thresholds);
  const hasRainReading = rainPercent !== null;
  const rainLevel = String(rain.level ?? "DRY").toUpperCase();
  const soilTriggered = hasSoilReading && soilMoisture >= thresholds.soilWarning;
  const rainTriggered = (hasRainReading && rainPercent >= thresholds.rainAdvisory) || rainLevel !== "DRY";
  const tiltTriggered = getDetectionState(tilt, ["tiltDetected", "detected", "value", "level", "status"]);
  const vibrationTriggered = getDetectionState(vibration, ["vibrationDetected", "detected", "value", "level", "status"]);

  const alerts = [];

  if (soilTriggered) {
    const isCritical = soilMoisture >= thresholds.soilEvacuation;
    alerts.push({
      id: "ALT-SOIL",
      title: isCritical ? "Critical Soil Moisture Detected" : "High Soil Moisture Detected",
      description: `Soil moisture reached ${soilMoisture}% and exceeded the ${thresholds.soilWarning}% threshold.`,
      device: "soilSensor",
      sensorType: "Soil Moisture Sensor",
      location,
      subLocation: "Slope monitoring area",
      severity: isCritical ? "CRITICAL" : "WARNING",
      status: "New",
      date: new Date().toLocaleDateString(),
      time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
      reading: `${soilMoisture}%`,
      threshold: `${thresholds.soilWarning}%`,
    });
  }

  if (rainTriggered) {
    const isCritical = hasRainReading && rainPercent >= thresholds.rainEvacuation;
    const displayPct = hasRainReading ? `${rainPercent}%` : "Detected";
    alerts.push({
      id: "ALT-RAIN",
      title: isCritical ? "Heavy Rain Detected" : "Rain Detected",
      description: `Rain sensor ${rainLevel === "DRY" ? "reported activity" : "is detecting rainfall"} at ${displayPct}.`,
      device: "slope-01",
      sensorType: "Rain Sensor",
      location,
      subLocation: "Slope monitoring area",
      severity: isCritical ? "CRITICAL" : "WARNING",
      status: "New",
      date: new Date().toLocaleDateString(),
      time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
      reading: displayPct,
      threshold: `${thresholds.rainAdvisory}%`,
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
  low: { soilAdvisory: 55, soilWarning: 85, soilEvacuation: 95, rainAdvisory: 50, rainTrigger: 80, rainWarning: 80, rainEvacuation: 95, tiltAdvisory: 5, tiltWarning: 10, tiltEvacuation: 15, vibrationAdvisory: 600, vibrationWarning: 800, vibrationEvacuation: 1000 },
  medium: { soilAdvisory: 45, soilWarning: 75, soilEvacuation: 85, rainAdvisory: 30, rainTrigger: 60, rainWarning: 60, rainEvacuation: 80, tiltAdvisory: 2, tiltWarning: 5, tiltEvacuation: 10, vibrationAdvisory: 300, vibrationWarning: 600, vibrationEvacuation: 800 },
  high: { soilAdvisory: 30, soilWarning: 60, soilEvacuation: 70, rainAdvisory: 15, rainTrigger: 35, rainWarning: 35, rainEvacuation: 60, tiltAdvisory: 1, tiltWarning: 2, tiltEvacuation: 5, vibrationAdvisory: 100, vibrationWarning: 300, vibrationEvacuation: 600 },
};

function SensorSettingsModal({ open, onClose, pairedDevices = [], selectedDeviceId = "", liveSensors = {} }) {
  const defaults = {
    soilAdvisory: 60,
    soilWarning: 75,
    soilEvacuation: 90,
    soilDryRaw: 4095,
    soilWetRaw: 1500,
    rainAdvisory: 30,
    rainTrigger: 60,
    rainWarning: 60,
    rainEvacuation: 80,
    rainDryRaw: 0,
    rainWetRaw: 4095,
    tiltAdvisory: 2,
    tiltWarning: 5,
    tiltEvacuation: 10,
    vibrationAdvisory: 300,
    vibrationWarning: 600,
    vibrationEvacuation: 800,
    vibrationEnabled: true,
    vibrationAlertLevel: "CAUTION",
    sensitivity: "medium",
    soilSampleCount: 8,
    soilStabilitySeconds: 3,
    rainSampleCount: 4,
    rainStabilitySeconds: 2,
    tiltStabilitySeconds: 2,
    vibrationStabilitySeconds: 1,
    multiSensorCount: 2,
  };
  const [settings, setSettings] = useState(defaults);
  const [settingsDeviceId, setSettingsDeviceId] = useState(selectedDeviceId || pairedDevices[0]?.deviceId || "");
  const [activeTab, setActiveTab] = useState("soil");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setSettingsDeviceId((current) => selectedDeviceId || current || pairedDevices[0]?.deviceId || "");
  }, [open, selectedDeviceId, pairedDevices]);

  useEffect(() => {
    if (!open || !firebaseDatabase) return undefined;
    const configPath = settingsDeviceId ? `sensorConfig/${settingsDeviceId}` : "sensorConfig";
    return onValue(dbRef(firebaseDatabase, configPath), (snapshot) => {
      const value = snapshot.val() ?? {};
      const rainWarn = normalizeRainThreshold(value.rain?.warning ?? value.rain?.trigger, defaults.rainWarning);
      setSettings({
        soilAdvisory: Number(value.soil?.advisory ?? defaults.soilAdvisory),
        soilWarning: Number(value.soil?.warning ?? defaults.soilWarning),
        soilEvacuation: Number(value.soil?.evacuation ?? defaults.soilEvacuation),
        soilDryRaw: Number(value.soil?.dryRaw ?? defaults.soilDryRaw),
        soilWetRaw: Number(value.soil?.wetRaw ?? defaults.soilWetRaw),
        rainAdvisory: normalizeRainThreshold(value.rain?.advisory, defaults.rainAdvisory),
        rainTrigger: normalizeRainThreshold(value.rain?.trigger, rainWarn),
        rainWarning: rainWarn,
        rainEvacuation: normalizeRainThreshold(value.rain?.evacuation, defaults.rainEvacuation),
        rainDryRaw: Number(value.rain?.dryRaw ?? defaults.rainDryRaw),
        rainWetRaw: Number(value.rain?.wetRaw ?? defaults.rainWetRaw),
        tiltAdvisory: Number(value.tilt?.advisory ?? defaults.tiltAdvisory),
        tiltWarning: Number(value.tilt?.warning ?? defaults.tiltWarning),
        tiltEvacuation: Number(value.tilt?.evacuation ?? defaults.tiltEvacuation),
        vibrationAdvisory: Number(value.vibration?.advisory ?? defaults.vibrationAdvisory),
        vibrationWarning: Number(value.vibration?.warning ?? defaults.vibrationWarning),
        vibrationEvacuation: Number(value.vibration?.evacuation ?? defaults.vibrationEvacuation),
        vibrationEnabled: value.vibration?.enabled !== false,
        vibrationAlertLevel: value.vibration?.alertLevel ?? defaults.vibrationAlertLevel,
        sensitivity: value.sensitivity ?? defaults.sensitivity,
        soilSampleCount: Number(value.response?.soilSampleCount ?? defaults.soilSampleCount),
        soilStabilitySeconds: Number(value.response?.soilStabilitySeconds ?? defaults.soilStabilitySeconds),
        rainSampleCount: Number(value.response?.rainSampleCount ?? defaults.rainSampleCount),
        rainStabilitySeconds: Number(value.response?.rainStabilitySeconds ?? defaults.rainStabilitySeconds),
        tiltStabilitySeconds: Number(value.response?.tiltStabilitySeconds ?? defaults.tiltStabilitySeconds),
        vibrationStabilitySeconds: Number(value.response?.vibrationStabilitySeconds ?? defaults.vibrationStabilitySeconds),
        multiSensorCount: Number(value.multiSensorCount ?? defaults.multiSensorCount),
      });
    });
  }, [open, settingsDeviceId]);

  const updateField = (key, value) => {
    setSettings((current) => {
      const next = { ...current, [key]: value };
      if (key === "rainWarning") next.rainTrigger = value;
      return next;
    });
  };

  const applyPreset = (presetKey) => {
    const preset = sensitivityPresets[presetKey];
    if (!preset) return;
    setSettings((current) => ({ ...current, sensitivity: presetKey, ...preset }));
  };

  const thresholdErrors = useMemo(() => {
    const errors = {};
    const checkOrder = (id, label, a, w, e) => {
      if (Number(a) > Number(w) || Number(w) > Number(e)) {
        errors[id] = `${label}: Caution (${a}) ≤ Warning (${w}) ≤ Danger (${e}) must hold.`;
      }
    };
    checkOrder("soil", "Soil Moisture", settings.soilAdvisory, settings.soilWarning, settings.soilEvacuation);
    checkOrder("rain", "Rainfall", settings.rainAdvisory, settings.rainWarning, settings.rainEvacuation);
    checkOrder("tilt", "Tilt", settings.tiltAdvisory, settings.tiltWarning, settings.tiltEvacuation);
    checkOrder("vibration", "Vibration", settings.vibrationAdvisory, settings.vibrationWarning, settings.vibrationEvacuation);
    if (Number(settings.soilDryRaw) === Number(settings.soilWetRaw)) {
      errors.soilRaw = "Dry raw ADC and Wet raw ADC must be different values.";
    }
    if (Number(settings.rainDryRaw) === Number(settings.rainWetRaw)) {
      errors.rainRaw = "Dry raw ADC and Wet raw ADC must be different values.";
    }
    return errors;
  }, [settings]);

  const saveSettings = async () => {
    const numericKeys = [
      "soilAdvisory", "soilWarning", "soilEvacuation", "soilDryRaw", "soilWetRaw",
      "rainAdvisory", "rainWarning", "rainEvacuation", "rainDryRaw", "rainWetRaw",
      "tiltAdvisory", "tiltWarning", "tiltEvacuation",
      "vibrationAdvisory", "vibrationWarning", "vibrationEvacuation",
      "soilSampleCount", "soilStabilitySeconds",
      "rainSampleCount", "rainStabilitySeconds",
      "tiltStabilitySeconds", "vibrationStabilitySeconds",
      "multiSensorCount",
    ];
    if (numericKeys.some((key) => !Number.isFinite(Number(settings[key])))) {
      toast.error("Unable to save sensor settings", { description: "Enter a valid number for every field." });
      return;
    }
    const firstError = Object.values(thresholdErrors)[0];
    if (firstError) {
      toast.error("Check threshold order", { description: firstError });
      return;
    }

    const clamp = (val, min, max) => Math.max(min, Math.min(max, Number(val)));
    const rainWarning = clamp(settings.rainWarning, 0, 100);
    setSaving(true);
    try {
      await set(dbRef(firebaseDatabase, settingsDeviceId ? `sensorConfig/${settingsDeviceId}` : "sensorConfig"), {
        soil: {
          advisory: clamp(settings.soilAdvisory, 0, 100),
          warning: clamp(settings.soilWarning, 0, 100),
          evacuation: clamp(settings.soilEvacuation, 0, 100),
          dryRaw: clamp(settings.soilDryRaw, 0, 4095),
          wetRaw: clamp(settings.soilWetRaw, 0, 4095),
        },
        rain: {
          advisory: clamp(settings.rainAdvisory, 0, 100),
          trigger: rainWarning,
          warning: rainWarning,
          evacuation: clamp(settings.rainEvacuation, 0, 100),
          dryRaw: clamp(settings.rainDryRaw, 0, 4095),
          wetRaw: clamp(settings.rainWetRaw, 0, 4095),
        },
        tilt: {
          advisory: clamp(settings.tiltAdvisory, 0, 90),
          warning: clamp(settings.tiltWarning, 0, 90),
          evacuation: clamp(settings.tiltEvacuation, 0, 90),
        },
        vibration: {
          advisory: clamp(settings.vibrationAdvisory, 0, 4095),
          warning: clamp(settings.vibrationWarning, 0, 4095),
          evacuation: clamp(settings.vibrationEvacuation, 0, 4095),
          enabled: settings.vibrationEnabled !== false,
          alertLevel: settings.vibrationAlertLevel || "CAUTION",
        },
        sensitivity: settings.sensitivity,
        response: {
          soilSampleCount: clamp(settings.soilSampleCount, 1, 32),
          soilStabilitySeconds: clamp(settings.soilStabilitySeconds, 0, 30),
          rainSampleCount: clamp(settings.rainSampleCount, 1, 32),
          rainStabilitySeconds: clamp(settings.rainStabilitySeconds, 0, 30),
          tiltStabilitySeconds: clamp(settings.tiltStabilitySeconds, 0, 30),
          vibrationStabilitySeconds: clamp(settings.vibrationStabilitySeconds, 0, 30),
        },
        multiSensorCount: clamp(settings.multiSensorCount, 1, 4),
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

  const tabs = [
    {
      id: "soil",
      label: "Soil Moisture",
      icon: Droplet,
      unit: "%",
      max: 100,
      help: "Set moisture percentage thresholds and calibrate the dry/wet raw ADC endpoints.",
      fields: [
        { key: "soilAdvisory", label: "Caution (%)", tone: "caution" },
        { key: "soilWarning", label: "Warning (%)", tone: "warning" },
        { key: "soilEvacuation", label: "Danger (%)", tone: "danger" },
      ],
      sampleKey: "soilSampleCount",
      delayKey: "soilStabilitySeconds",
      liveBadge: hasNumericReading(liveSensors?.soil?.moisturePercent)
        ? `Live: ${liveSensors.soil.moisturePercent}%${hasNumericReading(liveSensors?.soil?.rawValue) ? ` · Raw ADC: ${liveSensors.soil.rawValue}` : ""}`
        : "No live reading",
    },
    {
      id: "rain",
      label: "Rainfall",
      icon: CloudRain,
      unit: "%",
      max: 100,
      help: "Set wetness percentage thresholds and calibrate the dry/wet raw ADC endpoints.",
      fields: [
        { key: "rainAdvisory", label: "Light / Caution (%)", tone: "caution" },
        { key: "rainWarning", label: "Moderate / Warning (%)", tone: "warning" },
        { key: "rainEvacuation", label: "Heavy / Danger (%)", tone: "danger" },
      ],
      sampleKey: "rainSampleCount",
      delayKey: "rainStabilitySeconds",
      liveValue: null,
      liveBadge: (() => {
        const pct = getCalibratedRainPercent(liveSensors?.rain, { rainDryRaw: settings.rainDryRaw, rainWetRaw: settings.rainWetRaw });
        if (pct === null) return "No live reading";
        return `Live: ${pct}%${hasNumericReading(liveSensors?.rain?.rawValue) ? ` · Raw ADC: ${liveSensors.rain.rawValue}` : ""}`;
      })(),
    },
    {
      id: "tilt",
      label: "Tilt",
      icon: TriangleAlert,
      unit: "°",
      max: 90,
      help: "Configure slope angle change thresholds and how long movement must persist.",
      fields: [
        { key: "tiltAdvisory", label: "Caution (°)", tone: "caution" },
        { key: "tiltWarning", label: "Warning (°)", tone: "warning" },
        { key: "tiltEvacuation", label: "Danger (°)", tone: "danger" },
      ],
      sampleKey: null,
      delayKey: "tiltStabilitySeconds",
      liveValue: hasNumericReading(liveSensors?.tilt?.tiltChange) ? Number(liveSensors.tilt.tiltChange) : null,
      liveBadge: liveSensors?.tilt?.level
        ? `Live: ${liveSensors.tilt.level}${hasNumericReading(liveSensors?.tilt?.tiltChange) ? ` · ${liveSensors.tilt.tiltChange}°` : ""}`
        : "No live reading",
    },
    {
      id: "vibration",
      label: "Vibration",
      icon: Activity,
      unit: "state",
      max: 1,
      help: "SW-420 is a digital On/Off sensor (0 = Stable, 1 = Vibration detected). Configure alert behavior and confirmation delay.",
      fields: [
        { key: "vibrationAdvisory", label: "Caution", tone: "caution" },
        { key: "vibrationWarning", label: "Warning", tone: "warning" },
        { key: "vibrationEvacuation", label: "Danger", tone: "danger" },
      ],
      sampleKey: null,
      delayKey: "vibrationStabilitySeconds",
      liveValue: null,
      liveBadge: liveSensors?.vibration && Object.keys(liveSensors.vibration).length > 0
        ? `Live: ${liveSensors.vibration.vibrationDetected ? "1 (ON · Detected)" : "0 (OFF · Stable)"}`
        : "No live reading",
    },
  ];

  const currentTab = tabs.find((tab) => tab.id === activeTab) || tabs[0];
  const TabIcon = currentTab.icon;
  const [fCaution, fWarning, fDanger] = currentTab.fields;
  const vCaution = Number(settings[fCaution.key]) || 0;
  const vWarning = Number(settings[fWarning.key]) || 0;
  const vDanger = Number(settings[fDanger.key]) || 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3 backdrop-blur-sm animate-in fade-in sm:p-4">
      <div className="flex max-h-[calc(100vh-1.5rem)] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-[#dfe7e1] bg-white shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="sensor-settings-title">
        <div className="flex items-center justify-between border-b border-[#edf0ed] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <span className="grid h-9 w-9 place-items-center rounded-xl bg-[#eaf7ee] text-[#006b37]">
              <Settings size={18} />
            </span>
            <div>
              <h3 id="sensor-settings-title" className="text-base font-extrabold text-[#111827]">Sensor Settings & Calibration</h3>
              <p className="text-[11px] text-[#64748b]">Adjust raw thresholds, calibration endpoints, and response timing.</p>
            </div>
          </div>
          <button onClick={onClose} className="grid h-8 w-8 place-items-center rounded-lg text-[#64748b] hover:bg-slate-100" aria-label="Close sensor settings">
            <X size={18} />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block font-bold text-[#475569]">
              Target Deployment
              <select
                value={settingsDeviceId}
                onChange={(event) => setSettingsDeviceId(event.target.value)}
                className="mt-1.5 w-full rounded-xl border border-[#dfe7e1] bg-white px-3 py-2.5 text-xs font-semibold text-[#1f2937] outline-none focus:border-[#006b37]"
              >
                <option value="">All devices (default)</option>
                {pairedDevices.map((device) => (
                  <option key={device.deviceId} value={device.deviceId}>
                    {`${device.assignedLocation || "Unnamed deployment"} (${device.deviceId})`}
                  </option>
                ))}
              </select>
            </label>

            <div>
              <div className="font-bold text-[#475569]">Reaction Speed Preset</div>
              <div className="mt-1.5 grid grid-cols-3 gap-1 rounded-xl border border-[#dfe7e1] bg-[#f8faf9] p-1">
                {[
                  ["low", "Slow"],
                  ["medium", "Normal"],
                  ["high", "Fast"],
                ].map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => applyPreset(key)}
                    className={`rounded-lg py-2 text-xs font-bold transition ${
                      settings.sensitivity === key
                        ? "bg-[#006b37] text-white shadow-sm"
                        : "text-[#526057] hover:bg-white"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="flex gap-1.5 overflow-x-auto rounded-xl border border-[#dfe7e1] bg-[#f8faf9] p-1">
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const hasErr = Boolean(thresholdErrors[tab.id] || (tab.id === "soil" && thresholdErrors.soilRaw) || (tab.id === "rain" && thresholdErrors.rainRaw));
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-2 text-xs font-bold transition ${
                    activeTab === tab.id
                      ? "bg-white text-[#006b37] shadow-sm ring-1 ring-[#dfe7e1]"
                      : "text-[#64748b] hover:text-[#1e293b]"
                  }`}
                >
                  <Icon size={14} />
                  <span>{tab.label}</span>
                  {hasErr && <span className="h-2 w-2 rounded-full bg-[#dc2626]" />}
                </button>
              );
            })}
          </div>

          <div className="rounded-2xl border border-[#dfe7e1] bg-white p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#edf0ed] pb-3">
              <div className="flex items-center gap-2">
                <span className="grid h-8 w-8 place-items-center rounded-lg bg-[#eaf7ee] text-[#006b37]">
                  <TabIcon size={16} />
                </span>
                <div>
                  <div className="text-sm font-extrabold text-[#1e293b]">{currentTab.label}</div>
                  <div className="text-[11px] text-[#64748b]">{currentTab.help}</div>
                </div>
              </div>
              <span className="rounded-full bg-[#f1f5f9] px-2.5 py-1 text-[11px] font-bold text-[#334155]">
                {currentTab.liveBadge}
              </span>
            </div>

            {activeTab === "vibration" ? (
              <div className="mt-4 space-y-3">
                <div className="text-[11px] font-bold uppercase tracking-wider text-[#64748b]">Digital On / Off Configuration (SW-420)</div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="rounded-xl border border-[#e5ebe7] bg-[#fafcfb] p-3">
                    <div className="text-[11px] font-bold text-[#475569]">Vibration Detection</div>
                    <div className="mt-2 grid grid-cols-2 gap-1.5 rounded-lg border border-[#dfe7e1] bg-white p-1">
                      <button
                        type="button"
                        onClick={() => updateField("vibrationEnabled", true)}
                        className={`rounded-md py-1.5 text-xs font-bold transition ${
                          settings.vibrationEnabled !== false
                            ? "bg-[#006b37] text-white shadow-sm"
                            : "text-[#64748b] hover:bg-slate-50"
                        }`}
                      >
                        On (Enabled)
                      </button>
                      <button
                        type="button"
                        onClick={() => updateField("vibrationEnabled", false)}
                        className={`rounded-md py-1.5 text-xs font-bold transition ${
                          settings.vibrationEnabled === false
                            ? "bg-[#dc2626] text-white shadow-sm"
                            : "text-[#64748b] hover:bg-slate-50"
                        }`}
                      >
                        Off (Muted)
                      </button>
                    </div>
                  </div>

                  <div className="rounded-xl border border-[#e5ebe7] bg-[#fafcfb] p-3">
                    <label htmlFor="vibration-alert-level" className="block text-[11px] font-bold text-[#475569]">
                      Alert Level When Triggered (1)
                    </label>
                    <select
                      id="vibration-alert-level"
                      disabled={settings.vibrationEnabled === false}
                      value={settings.vibrationAlertLevel || "CAUTION"}
                      onChange={(event) => updateField("vibrationAlertLevel", event.target.value)}
                      className="mt-2 w-full rounded-lg border border-[#dfe7e1] bg-white px-3 py-2 text-xs font-bold text-[#1f2937] outline-none focus:border-[#006b37] disabled:opacity-50"
                    >
                      <option value="CAUTION">Caution</option>
                      <option value="WARNING">Warning</option>
                      <option value="DANGER">Danger</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2 rounded-xl bg-[#f8faf9] p-2 text-center text-[11px] font-bold">
                  <div className="rounded-lg bg-[#eaf7ee] px-3 py-2 text-[#15803d]">
                    0 (OFF · No vibration)<br />Normal / Stable
                  </div>
                  <div className={`rounded-lg px-3 py-2 ${
                    settings.vibrationEnabled === false
                      ? "bg-[#f1f5f9] text-[#64748b]"
                      : settings.vibrationAlertLevel === "DANGER"
                        ? "bg-[#fee2e2] text-[#b91c1c]"
                        : settings.vibrationAlertLevel === "WARNING"
                          ? "bg-[#fff7ed] text-[#c2410c]"
                          : "bg-[#fff8e6] text-[#a16207]"
                  }`}>
                    1 (ON · Vibration detected)<br />{settings.vibrationEnabled === false ? "Ignored (Off)" : (settings.vibrationAlertLevel || "CAUTION")}
                  </div>
                </div>
              </div>
            ) : (
              <div className="mt-4">
                <div className="mb-2 text-[11px] font-bold uppercase tracking-wider text-[#64748b]">Alert Thresholds</div>
                <div className="grid gap-3 sm:grid-cols-3">
                  {currentTab.fields.map((field) => (
                    <div key={field.key} className="rounded-xl border border-[#e5ebe7] bg-[#fafcfb] p-3">
                      <div className="flex items-center justify-between gap-1.5">
                        <label htmlFor={`thresh-${field.key}`} className={`text-[11px] font-extrabold ${
                          field.tone === "danger" ? "text-[#b42318]" : field.tone === "warning" ? "text-[#b45309]" : "text-[#a16207]"
                        }`}>
                          {field.label}
                        </label>
                        {currentTab.id !== "soil" && currentTab.liveValue !== null && (
                          <button
                            type="button"
                            onClick={() => updateField(field.key, currentTab.liveValue)}
                            className="shrink-0 rounded-md bg-[#eaf7ee] px-1.5 py-0.5 text-[10px] font-bold text-[#087442] hover:bg-[#d7f0df]"
                            title={`Set to live reading (${currentTab.liveValue})`}
                          >
                            Live ({currentTab.liveValue})
                          </button>
                        )}
                      </div>
                      <input
                        id={`thresh-${field.key}`}
                        aria-label={field.label}
                        type="number"
                        min="0"
                        max={currentTab.max}
                        value={settings[field.key]}
                        onChange={(event) => updateField(field.key, event.target.value)}
                        className="mt-1.5 w-full rounded-lg border border-[#dfe7e1] bg-white px-2.5 py-2 text-sm font-bold text-[#1f2937] outline-none focus:border-[#006b37]"
                      />
                    </div>
                  ))}
                </div>

                <div className="mt-3 grid grid-cols-4 gap-1.5 rounded-xl bg-[#f8faf9] p-2 text-center text-[10px] font-bold">
                  <div className="rounded-lg bg-[#eaf7ee] px-2 py-1.5 text-[#15803d]">
                    Normal<br />&lt; {vCaution} {currentTab.unit}
                  </div>
                  <div className="rounded-lg bg-[#fff8e6] px-2 py-1.5 text-[#a16207]">
                    Caution<br />{vCaution}–{Math.max(vCaution, vWarning - 1)} {currentTab.unit}
                  </div>
                  <div className="rounded-lg bg-[#fff7ed] px-2 py-1.5 text-[#c2410c]">
                    Warning<br />{vWarning}–{Math.max(vWarning, vDanger - 1)} {currentTab.unit}
                  </div>
                  <div className="rounded-lg bg-[#fee2e2] px-2 py-1.5 text-[#b91c1c]">
                    Danger<br />≥ {vDanger} {currentTab.unit}
                  </div>
                </div>

                {thresholdErrors[currentTab.id] && (
                  <p className="mt-2 rounded-lg border border-[#fecaca] bg-[#fef2f2] px-3 py-2 text-[11px] font-semibold text-[#b91c1c]">
                    {thresholdErrors[currentTab.id]}
                  </p>
                )}
              </div>
            )}

            {(activeTab === "soil" || activeTab === "rain") && (() => {
              const isSoil = activeTab === "soil";
              const dryKey = isSoil ? "soilDryRaw" : "rainDryRaw";
              const wetKey = isSoil ? "soilWetRaw" : "rainWetRaw";
              const rawErr = isSoil ? thresholdErrors.soilRaw : thresholdErrors.rainRaw;
              const liveAdc = isSoil
                ? (hasNumericReading(liveSensors?.soil?.rawValue) ? Number(liveSensors.soil.rawValue) : null)
                : (hasNumericReading(liveSensors?.rain?.rawValue) ? Number(liveSensors.rain.rawValue) : null);
              const previewPercent = liveAdc !== null
                ? getCalibratedSoilPercent({ rawValue: liveAdc }, { soilDryRaw: settings[dryKey], soilWetRaw: settings[wetKey] })
                : null;
              return (
                <div className="mt-4 border-t border-[#edf0ed] pt-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-[11px] font-bold uppercase tracking-wider text-[#64748b]">Raw ADC Calibration (ESP32)</div>
                    {previewPercent !== null && (
                      <span className="rounded-full bg-[#eaf7ee] px-2.5 py-0.5 text-[11px] font-bold text-[#087442]">
                        Preview with live raw ({liveAdc}): {previewPercent}%
                      </span>
                    )}
                  </div>
                  <p className="mt-1 mb-2.5 text-[11px] text-[#64748b]">
                    {isSoil
                      ? "Capacitive soil sensors output a higher ADC when dry and lower ADC when wet. Place the probe in air or water and click Set from live."
                      : "Calibrate the rain plate's dry baseline (0%) and full-water (100%) raw ADC values for your hardware module."}
                  </p>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="rounded-xl border border-[#e5ebe7] bg-[#fafcfb] p-3">
                      <div className="flex items-center justify-between gap-2">
                        <label htmlFor={`${activeTab}-dry-raw`} className="text-[11px] font-bold text-[#475569]">Dry Raw Value (0% ADC)</label>
                        {liveAdc !== null && (
                          <button
                            type="button"
                            onClick={() => updateField(dryKey, liveAdc)}
                            className="rounded-md bg-[#eaf7ee] px-2 py-0.5 text-[10px] font-bold text-[#087442] hover:bg-[#d7f0df]"
                          >
                            Set from live ({liveAdc})
                          </button>
                        )}
                      </div>
                      <input
                        id={`${activeTab}-dry-raw`}
                        type="number"
                        min="0"
                        max="4095"
                        value={settings[dryKey]}
                        onChange={(event) => updateField(dryKey, event.target.value)}
                        className="mt-1.5 w-full rounded-lg border border-[#dfe7e1] bg-white px-3 py-2 text-xs font-bold text-[#1f2937] outline-none focus:border-[#006b37]"
                      />
                    </div>
                    <div className="rounded-xl border border-[#e5ebe7] bg-[#fafcfb] p-3">
                      <div className="flex items-center justify-between gap-2">
                        <label htmlFor={`${activeTab}-wet-raw`} className="text-[11px] font-bold text-[#475569]">Wet Raw Value (100% ADC)</label>
                        {liveAdc !== null && (
                          <button
                            type="button"
                            onClick={() => updateField(wetKey, liveAdc)}
                            className="rounded-md bg-[#eaf7ee] px-2 py-0.5 text-[10px] font-bold text-[#087442] hover:bg-[#d7f0df]"
                          >
                            Set from live ({liveAdc})
                          </button>
                        )}
                      </div>
                      <input
                        id={`${activeTab}-wet-raw`}
                        type="number"
                        min="0"
                        max="4095"
                        value={settings[wetKey]}
                        onChange={(event) => updateField(wetKey, event.target.value)}
                        className="mt-1.5 w-full rounded-lg border border-[#dfe7e1] bg-white px-3 py-2 text-xs font-bold text-[#1f2937] outline-none focus:border-[#006b37]"
                      />
                    </div>
                  </div>
                  {rawErr && (
                    <p className="mt-2 rounded-lg border border-[#fecaca] bg-[#fef2f2] px-3 py-2 text-[11px] font-semibold text-[#b91c1c]">
                      {rawErr}
                    </p>
                  )}
                </div>
              );
            })()}

            <div className="mt-4 border-t border-[#edf0ed] pt-4">
              <div className="mb-2 text-[11px] font-bold uppercase tracking-wider text-[#64748b]">Signal Smoothing & Delay</div>
              <div className="grid gap-3 sm:grid-cols-2">
                {currentTab.sampleKey && (
                  <label className="block text-[11px] font-bold text-[#475569]">
                    Readings to average (1–32)
                    <input
                      type="number"
                      min="1"
                      max="32"
                      value={settings[currentTab.sampleKey]}
                      onChange={(event) => updateField(currentTab.sampleKey, event.target.value)}
                      className="mt-1 w-full rounded-lg border border-[#dfe7e1] bg-white px-3 py-2 text-xs font-bold text-[#1f2937] outline-none focus:border-[#006b37]"
                    />
                  </label>
                )}
                <label className="block text-[11px] font-bold text-[#475569]">
                  Confirmation wait time (seconds)
                  <input
                    type="number"
                    min="0"
                    max="30"
                    value={settings[currentTab.delayKey]}
                    onChange={(event) => updateField(currentTab.delayKey, event.target.value)}
                    className="mt-1 w-full rounded-lg border border-[#dfe7e1] bg-white px-3 py-2 text-xs font-bold text-[#1f2937] outline-none focus:border-[#006b37]"
                  />
                </label>
              </div>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[#edf0ed] bg-[#fafcfb] px-5 py-3.5">
          <button
            type="button"
            disabled={saving}
            onClick={() => setSettings(defaults)}
            className="mr-auto rounded-lg border border-[#dfe7e1] bg-white px-3.5 py-2 text-xs font-bold text-[#64748b] hover:bg-slate-50 disabled:opacity-60"
          >
            Restore Defaults
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-[#dfe7e1] bg-white px-4 py-2 text-xs font-bold text-[#64748b] hover:bg-slate-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={saving || Object.keys(thresholdErrors).length > 0}
            onClick={() => void saveSettings()}
            className="rounded-lg bg-[#006b37] px-4 py-2 text-xs font-bold text-white hover:bg-[#00522a] disabled:cursor-not-allowed disabled:opacity-60"
          >
            {saving ? "Saving..." : "Save Changes"}
          </button>
        </div>
      </div>
    </div>
  );
}

const buildReadableLiveAlerts = (liveSensors = {}, location = "Monitoring location unavailable", sensorHistory = {}, thresholds = defaultSensorThresholds) => {
  const soil = liveSensors.soil ?? {};
  const rain = liveSensors.rain ?? {};
  const tilt = liveSensors.tilt ?? {};
  const vibration = liveSensors.vibration ?? {};
  const calibratedSoil = getCalibratedSoilPercent(soil, thresholds);
  const hasSoilReading = calibratedSoil !== null;
  const soilMoisture = hasSoilReading ? calibratedSoil : 0;
  const calibratedRain = getCalibratedRainPercent(rain, thresholds);
  const rainValue = calibratedRain !== null ? calibratedRain : 0;
  const tiltDetected = getDetectionState(tilt, ["tiltDetected", "detected", "value", "level", "status"]);
  const vibrationDetected = getDetectionState(vibration, ["vibrationDetected", "detected", "value", "level", "status"]);
  const movementDetected = tiltDetected || vibrationDetected;
  const detectedAt = Math.max(Number(soil.receivedAt ?? 0), Number(rain.receivedAt ?? 0), Number(tilt.receivedAt ?? 0), Number(vibration.receivedAt ?? 0));
  const alerts = [];

  const addHistoryAlerts = (type, title, description, condition, recommended, reading, threshold, danger = false) => {
    (sensorHistory[type] ?? []).forEach((record, index) => {
      const value = getHistoryValue(type, record, thresholds);
      const exceedsThreshold = type === "soil" ? value >= thresholds.soilAdvisory : type === "rain" ? value >= thresholds.rainTrigger : value === 1;
      if (!exceedsThreshold) return;
      const detectedAt = getHistoryTimestamp(record);
      alerts.push({ id: `history-${type}-${detectedAt}-${index}`, title, description: description(value), location, detectedAt, condition: condition(value), status: "resolved", recommended, reading: reading(value), threshold, danger, historical: true });
    });
  };

  addHistoryAlerts("soil", "Elevated Soil Moisture", (value) => `Historical sensor reading reached ${value}% and exceeded the normal range.`, (value) => value >= thresholds.soilWarning ? "High soil moisture" : "Elevated soil moisture", "Review the reading alongside rainfall and movement history.", (value) => `${value}%`, `${thresholds.soilAdvisory}%`, true);
  addHistoryAlerts("rain", "Rainfall Exceeded Normal", (value) => `Historical rain sensor reading reached ${value}% and exceeded the normal range.`, (value) => value >= thresholds.rainEvacuation ? "Heavy rainfall" : "Moderate rainfall", "Review rainfall alongside soil moisture and movement history.", (value) => `${value}%`, `${thresholds.rainTrigger}%`);
  addHistoryAlerts("tilt", "Possible Slope Movement", () => "The historical tilt sensor record detected a change in slope position.", () => "Movement detected", "Compare this event with rainfall and soil moisture readings.", () => "Detected", "No movement");
  addHistoryAlerts("vibration", "Ground Vibration Detected", () => "The historical vibration sensor record detected ground movement.", () => "Vibration detected", "Review the monitored area if vibration persists.", () => "Detected", "No movement");

  if (rainValue >= thresholds.rainEvacuation && hasSoilReading && soilMoisture >= thresholds.soilEvacuation && movementDetected) {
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

  if (rainValue >= thresholds.rainTrigger) {
    const heavy = rainValue >= thresholds.rainEvacuation;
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

  if (hasSoilReading && soilMoisture >= thresholds.soilAdvisory) {
    const high = soilMoisture >= thresholds.soilWarning;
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

function SimplifiedAlertsPage({ liveSensors = {}, profile = {}, sensorHistory = {}, setPage, pairedDevices = [], selectedDeviceId = "", onSelectDeviceId, sensorThresholds = defaultSensorThresholds }) {
  const [searchTerm, setSearchTerm] = useState("");
  const [filter, setFilter] = useState("all");
  const [selectedAlert, setSelectedAlert] = useState(null);
  const barangay = profile.barangay ? (/^barangay\b/i.test(profile.barangay) ? profile.barangay : `Barangay ${profile.barangay}`) : "";
  const profileLocation = [barangay, profile.city].filter(Boolean).join(", ");
  const activeDevice = pairedDevices.find((device) => device.deviceId === selectedDeviceId);
  const location = activeDevice?.assignedLocation || profileLocation || "Monitoring area not set";
  const selectedHistory = filterHistoryForDevice(sensorHistory, selectedDeviceId);
  const alerts = [...buildReadableLiveAlerts(liveSensors, location, selectedHistory, sensorThresholds)].sort((a, b) => b.detectedAt - a.detectedAt);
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

  const incidentTypes = [...new Set(reports.map((report) => report.type))].sort();
  const filteredReports = reports.filter((report) => {
    const query = searchTerm.trim().toLowerCase();
    const matchesSearch = !query || [report.type, report.description, report.location, report.reporter]
      .some((value) => String(value).toLowerCase().includes(query));
    return matchesSearch
      && (statusFilter === "All" || report.status === statusFilter)
      && (typeFilter === "All" || report.type === typeFilter);
  });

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

function SafeAnnouncementsPage({ announcementFormOpen, setAnnouncementFormOpen, currentUser }) {
  const [announcements, setAnnouncements] = useState([]);
  const [searchTerm, setSearchTerm] = useState("");
  const [statusFilter, setStatusFilter] = useState("All Status");
  const [typeFilter, setTypeFilter] = useState("All Types");
  const [priorityFilter, setPriorityFilter] = useState("All Priority");
  const [dateRangeFilter, setDateRangeFilter] = useState("all");
  const [customDateStart, setCustomDateStart] = useState("");
  const [customDateEnd, setCustomDateEnd] = useState("");
  const [currentPage, setCurrentPage] = useState(1);
  const pageSize = 6;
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

  const typeTitleSuggestions = (() => {
    const typeDefault = announcementTypeMeta[form.type]?.defaultTitle;
    const items = [
      ...(typeDefault ? [typeDefault] : []),
      ...savedTitles,
    ];

    const query = form.title.trim().toLowerCase();
    if (!query) return [...new Set(items)].slice(0, 6);

    return [...new Set(items.filter((item) => item.toLowerCase().includes(query)))].slice(0, 6);
  })();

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

  const [nowTs, setNowTs] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNowTs(Date.now()), 15000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!firebaseDatabase) return;

    const announcementsRef = dbRef(firebaseDatabase, "announcements");
    const unsubscribe = onValue(announcementsRef, (snapshot) => {
      const value = snapshot.val() ?? {};
      const rows = Object.entries(value)
        .filter(([, item]) => item?.createdByUid === currentUser?.uid)
        .map(([id, item]) => {
          const rawDesc = item?.description || item?.message || "";
          const plainDesc = stripRichTextToPlainText(rawDesc);
          return {
            id,
            title: item?.title || "Untitled announcement",
            desc: plainDesc ? rawDesc : "",
            plainDesc: plainDesc || "No description provided.",
            type: item?.type || "Information",
            priority: item?.priority || "Medium",
            status: item?.status || "Published",
            scheduledAt: item?.scheduledAt || null,
            publishedAt: item?.publishedAt || null,
            createdAt: Number(item?.createdAt || Date.now()),
            createdByUid: item?.createdByUid || null,
            createdByEmail: item?.createdByEmail || null,
          };
        })
        .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

      setAnnouncements(rows);
    });

    return () => unsubscribe();
  }, [currentUser?.uid, stripRichTextToPlainText]);

  useEffect(() => {
    if (!firebaseDatabase || announcements.length === 0) return;
    const due = announcements.filter(
      (row) => row.status === "Scheduled" && row.scheduledAt && Number(row.scheduledAt) <= nowTs
    );
    due.forEach((row) => {
      void update(dbRef(firebaseDatabase, `announcements/${row.id}`), {
        status: "Published",
        publishedAt: Number(row.scheduledAt) || nowTs,
      }).catch(() => {});
    });
  }, [announcements, nowTs]);

  const displayAnnouncements = announcements.map((row) => {
    const isArchived = row.status === "Archived";
    const isScheduled = row.status === "Scheduled"
      ? (!row.scheduledAt || Number(row.scheduledAt) > nowTs)
      : Boolean(row.scheduledAt && Number(row.scheduledAt) > nowTs);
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

  const visibleAnnouncements = displayAnnouncements;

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

    const recordTime = Number(
      row.status === "Scheduled" && row.scheduledAt
        ? row.scheduledAt
        : row.publishedAt || row.createdAt || 0
    );
    let matchesDate = true;
    if (dateRangeFilter === "today") {
      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);
      matchesDate = recordTime >= startOfToday.getTime();
    } else if (dateRangeFilter === "7d") {
      matchesDate = recordTime >= Date.now() - 7 * 24 * 60 * 60 * 1000;
    } else if (dateRangeFilter === "30d") {
      matchesDate = recordTime >= Date.now() - 30 * 24 * 60 * 60 * 1000;
    } else if (dateRangeFilter === "custom") {
      const startTs = customDateStart ? new Date(`${customDateStart}T00:00:00`).getTime() : null;
      const endTs = customDateEnd ? new Date(`${customDateEnd}T23:59:59.999`).getTime() : null;
      if (startTs !== null && Number.isFinite(startTs) && recordTime < startTs) matchesDate = false;
      if (endTs !== null && Number.isFinite(endTs) && recordTime > endTs) matchesDate = false;
    }

    return matchesSearch && matchesStatus && matchesType && matchesPriority && matchesDate;
  });

  const totalPages = Math.max(1, Math.ceil(filteredAnnouncements.length / pageSize));
  const safePage = Math.min(currentPage, totalPages);
  const paginatedAnnouncements = filteredAnnouncements.slice((safePage - 1) * pageSize, safePage * pageSize);
  const firstShown = filteredAnnouncements.length ? (safePage - 1) * pageSize + 1 : 0;
  const lastShown = Math.min(safePage * pageSize, filteredAnnouncements.length);

  useEffect(() => {
    setCurrentPage(1);
  }, [searchTerm, statusFilter, typeFilter, priorityFilter, dateRangeFilter, customDateStart, customDateEnd]);

  const handleDeleteAnnouncement = useCallback(async (announcementId) => {
    if (!announcementId || !firebaseDatabase) {
      toast.error("Database is not configured.");
      return;
    }
    try {
      await remove(dbRef(firebaseDatabase, `announcements/${announcementId}`));
      setMenuAnnouncementId(null);
      setAnnouncementToDelete(null);
      toast.success("Announcement deleted.", {
        description: "The announcement has been permanently removed from Firebase.",
      });
    } catch (error) {
      toast.error("Unable to delete announcement.", {
        description: error?.message || "Please try again.",
      });
    }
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
        createdByUid: announcement.createdByUid || currentUser?.uid || null,
        createdByEmail: announcement.createdByEmail || currentUser?.email || null,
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
  }, [currentUser?.email, currentUser?.uid]);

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
        createdByUid: announcement.createdByUid || currentUser?.uid || null,
        createdByEmail: announcement.createdByEmail || currentUser?.email || null,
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
  }, [currentUser?.email, currentUser?.uid]);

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
    const plainMessage = stripRichTextToPlainText(message);

    if (!title || !plainMessage) {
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
        createdByUid: firebaseAuth.currentUser?.uid || null,
        createdByEmail: firebaseAuth.currentUser?.email || null,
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
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-2 rounded-lg border border-[#dfe6e1] bg-white px-3 py-2 text-xs font-medium text-[#475569] shadow-sm">
                <CalendarDays size={15} className="text-[#475569]" />
                <select
                  aria-label="Filter announcements by date range"
                  value={dateRangeFilter}
                  onChange={(e) => setDateRangeFilter(e.target.value)}
                  className="bg-transparent font-medium text-[#475569] outline-none"
                >
                  <option value="all">All Dates</option>
                  <option value="today">Today</option>
                  <option value="7d">Last 7 Days</option>
                  <option value="30d">Last 30 Days</option>
                  <option value="custom">Custom Range</option>
                </select>
              </div>
              {dateRangeFilter === "custom" && (
                <div className="flex items-center gap-1.5">
                  <input
                    type="date"
                    aria-label="Start date"
                    value={customDateStart}
                    onChange={(e) => setCustomDateStart(e.target.value)}
                    className="rounded-lg border border-[#dfe6e1] bg-white px-2.5 py-1.5 text-xs text-[#334155] outline-none focus:border-[#006b37]"
                  />
                  <span className="text-xs text-[#64748b]">to</span>
                  <input
                    type="date"
                    aria-label="End date"
                    value={customDateEnd}
                    onChange={(e) => setCustomDateEnd(e.target.value)}
                    className="rounded-lg border border-[#dfe6e1] bg-white px-2.5 py-1.5 text-xs text-[#334155] outline-none focus:border-[#006b37]"
                  />
                </div>
              )}
            </div>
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
                paginatedAnnouncements.map((row, idx) => {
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
                            <div className="text-[11px] text-[#64748b] line-clamp-2 leading-relaxed">{row.plainDesc}</div>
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
          <div>Showing {firstShown} to {lastShown} of {filteredAnnouncements.length} announcements</div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={safePage === 1}
              onClick={() => setCurrentPage((page) => Math.max(1, page - 1))}
              aria-label="Previous page"
              className="grid h-8 w-8 place-items-center rounded-lg border border-[#e2e8f0] bg-white text-[#64748b] hover:bg-slate-50 transition disabled:opacity-40"
            >
              &lt;
            </button>
            {Array.from({ length: totalPages }, (_, index) => index + 1).map((page) => (
              <button
                key={page}
                type="button"
                onClick={() => setCurrentPage(page)}
                className={`grid h-8 w-8 place-items-center rounded-lg font-bold transition ${page === safePage ? "bg-[#006b37] text-white shadow-sm" : "border border-[#e2e8f0] bg-white text-[#64748b] hover:bg-slate-50"}`}
              >
                {page}
              </button>
            ))}
            <button
              type="button"
              disabled={safePage === totalPages}
              onClick={() => setCurrentPage((page) => Math.min(totalPages, page + 1))}
              aria-label="Next page"
              className="grid h-8 w-8 place-items-center rounded-lg border border-[#e2e8f0] bg-white text-[#64748b] hover:bg-slate-50 transition disabled:opacity-40"
            >
              &gt;
            </button>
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
                {selectedAnnouncement.desc ? (
                  <div
                    className="mt-2 whitespace-pre-wrap leading-6 text-[#1f2937] rich-text-content"
                    dangerouslySetInnerHTML={{ __html: selectedAnnouncement.desc }}
                  />
                ) : (
                  <p className="mt-2 text-xs text-[#64748b]">No description provided.</p>
                )}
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
                <p className="text-xs text-[#64748b]">This will permanently remove it from Firebase.</p>
              </div>
            </div>

            <div className="mt-5 rounded-xl border border-[#f3dada] bg-[#fff7f7] p-3 text-sm text-[#334155]">
              <div className="font-bold text-[#111827]">{announcementToDelete.title}</div>
              <div className="mt-1 text-xs text-[#64748b]">This action cannot be undone.</div>
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <button type="button" onClick={() => setAnnouncementToDelete(null)} className="rounded-lg border border-[#dfe7e1] bg-white px-4 py-2.5 text-xs font-bold text-[#334155] hover:bg-slate-50 transition">
                Cancel
              </button>
              <button type="button" onClick={() => handleDeleteAnnouncement(announcementToDelete.id)} className="rounded-lg bg-[#dc2626] px-4 py-2.5 text-xs font-bold text-white hover:bg-[#b91c1c] transition">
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

  const filteredOptions = (() => {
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
  })();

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
      const email = draft.email?.trim().toLowerCase() || "";
      const phone = draft.phone?.trim() || "";
      const office = draft.office?.trim() || "";
      const barangay = draft.barangay?.trim() || "";
      const city = draft.city?.trim() || "";
      const updatedAt = new Date().toISOString();
      const user = currentUser || firebaseAuth?.currentUser;

      if (!user?.uid || !firebaseDatabase) {
        throw new Error("Your account profile is not available right now.");
      }
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new Error("Enter a valid email address.");
      }
      if (email !== String(user.email || "").toLowerCase()) {
        await updateEmail(user, email);
      }

      await update(dbRef(firebaseDatabase, `users/${user.uid}`), {
        displayName,
        email,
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
        email,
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
                type="email"
                onChange={handleDraftFieldChange("email")}
                className="mt-2 w-full rounded-lg border border-[#dce4df] bg-white px-3 py-2.5 text-sm font-normal text-[#334155] outline-none focus:border-[#087442]"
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
                    aria-pressed={Boolean(preferences[key])}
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

function AdminRequest({ onBack }) {
  const [form, setForm] = useState({ fullName: "", email: "" });
  const [busy, setBusy] = useState(false);
  const submit = async (event) => { event.preventDefault(); setBusy(true); try { const requestRef = push(dbRef(firebaseDatabase, "adminRequests")); await set(requestRef, { fullName: form.fullName.trim(), email: form.email.trim().toLowerCase(), status: "pending", requestedAt: Date.now() }); toast.success("Request sent", { description: "A super admin will review your request." }); onBack(); } catch (error) { toast.error("Request failed", { description: error.message || "Unable to submit request." }); } finally { setBusy(false); } };
  return <main className="grid min-h-screen place-items-center bg-white px-4 py-8"><form onSubmit={submit} className="w-full max-w-md rounded-2xl border border-[#dfe7e1] bg-white p-8 shadow-sm"><Logo small /><h1 className="mt-8 text-2xl font-extrabold text-[#1e293b]">Request Admin Access</h1><p className="mt-2 text-sm text-[#64748b]">Submit your details for super-admin approval.</p><div className="mt-6 space-y-4"><label className="block text-xs font-bold text-[#334155]">Full name<input required value={form.fullName} onChange={(event) => setForm({ ...form, fullName: event.target.value })} className="mt-1.5 w-full rounded-lg border border-[#dce4df] px-3 py-2.5 text-sm" /></label><label className="block text-xs font-bold text-[#334155]">Email address<input required type="email" value={form.email} onChange={(event) => setForm({ ...form, email: event.target.value })} className="mt-1.5 w-full rounded-lg border border-[#dce4df] px-3 py-2.5 text-sm" /></label></div><button disabled={busy} className="mt-5 w-full rounded-lg bg-[#087442] px-4 py-3 text-sm font-bold text-white disabled:opacity-60">{busy ? "Sending..." : "Submit Request"}</button><button type="button" onClick={onBack} className="mt-3 w-full text-sm font-bold text-[#087442]">Back to login</button></form></main>;
}

function AdminBootstrap({ onBack, onForgotPassword }) {
  const [superAdmin, setSuperAdmin] = useState({ email: "", password: "" });
  const [form, setForm] = useState({ firstName: "", lastName: "", email: "", phone: "", password: "" }); const [verificationCode, setVerificationCode] = useState(""); const [codeSent, setCodeSent] = useState(false);
  const [admins, setAdmins] = useState([]);
  const [temporaryPassword, setTemporaryPassword] = useState("");
  const [verified, setVerified] = useState(false);
  const [busy, setBusy] = useState(false);
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  useEffect(() => {
    let active = true;
    const verifyExistingSession = async () => {
      const user = firebaseAuth.currentUser;
      if (!user) return;
      const snapshot = await get(dbRef(firebaseDatabase, `users/${user.uid}`));
      const role = String(snapshot.val()?.role || "").toLowerCase().replace(/[\s_-]/g, "");
      if (active && role === "superadmin") {
        setVerified(true);
        await loadAdmins();
      } else if (active) {
        await signOut(firebaseAuth);
        toast.error("Super admin access required", { description: "Only accounts with the superadmin role can access this page." });
      }
    };
    void verifyExistingSession();
    return () => { active = false; };
  }, []);
  const loadAdmins = async () => { const usersSnapshot = await get(dbRef(firebaseDatabase, "users")); const users = usersSnapshot.val() ?? {}; setAdmins(Object.entries(users).filter(([, profile]) => profile?.admin === true || ["admin", "administrator", "bdrrmc", "superadmin"].includes(String(profile?.role || "").toLowerCase())).map(([uid, profile]) => ({ uid, ...profile }))); };
  const submit = async (event) => { event.preventDefault(); setBusy(true); try { if (!verified) { const credential = await signInWithEmailAndPassword(firebaseAuth, superAdmin.email.trim(), superAdmin.password); const snapshot = await get(dbRef(firebaseDatabase, `users/${credential.user.uid}`)); const role = String(snapshot.val()?.role || "").toLowerCase().replace(/[\s_-]/g, ""); if (role !== "superadmin") { await signOut(firebaseAuth); throw new Error("Only accounts with the superadmin role can access this page."); } setVerified(true); await loadAdmins(); toast.success("Super admin verified"); return; } const email = form.email.trim().toLowerCase(); if (!/^[^\s@]+@gmail\.com$/.test(email)) throw new Error("Use a valid Gmail address ending in @gmail.com."); if (!codeSent) { const token = await firebaseAuth.currentUser?.getIdToken(); const response = await fetch("/api/admin-verification/send", { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ email }) }); const result = await response.json(); if (!response.ok) throw new Error(result.error || "Unable to send verification code."); setCodeSent(true); toast.success("Verification code sent", { description: "Check the Gmail inbox and enter the six-digit code." }); return; } const token = await firebaseAuth.currentUser?.getIdToken(); const verifyResponse = await fetch("/api/admin-verification/verify", { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ email, code: verificationCode }) }); const verifyResult = await verifyResponse.json(); if (!verifyResponse.ok) throw new Error(verifyResult.error || "Invalid verification code."); const password = form.password || crypto.randomUUID().replace(/-/g, "").slice(0, 12) + "A1!"; const response = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${firebaseApp.options.apiKey}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password, returnSecureToken: false }) }); const result = await response.json(); if (!response.ok) throw new Error(result.error?.message || "Unable to create administrator."); const fullName = [form.firstName, form.lastName].map((value) => value.trim()).filter(Boolean).join(" "); await set(dbRef(firebaseDatabase, `users/${result.localId}`), { uid: result.localId, email: form.email.trim().toLowerCase(), fullName, firstName: form.firstName.trim(), lastName: form.lastName.trim(), phone: form.phone.trim(), role: "administrator", admin: true, memberSince: Date.now(), createdBy: firebaseAuth.currentUser?.uid || null }); let setupEmailSent = true; try { await sendPasswordResetEmail(firebaseAuth, email); } catch (emailError) { setupEmailSent = false; console.error("Administrator setup email failed:", emailError); } setTemporaryPassword(password); setForm({ firstName: "", lastName: "", email: "", phone: "", password: "" }); setVerificationCode(""); setCodeSent(false); await loadAdmins(); toast.success("Administrator account created", { description: setupEmailSent ? "A password setup email was sent to the new admin." : "Account created, but Firebase could not send the setup email. Check Firebase Auth email settings and quota." }); } catch (error) { toast.error(verified ? "Unable to create account" : "Super admin login failed", { description: error.message }); } finally { setBusy(false); } };
  if (!verified) return <main className="grid min-h-screen place-items-center bg-white px-4"><form onSubmit={submit} className="w-full max-w-md rounded-2xl border border-[#dfe7e1] p-8 shadow-sm"><Logo small subtitle="Super Admin Dashboard" /><h1 className="mt-8 text-2xl font-extrabold text-[#1e293b]">Super Admin Access</h1><p className="mt-2 text-sm text-[#64748b]">Sign in to manage administrator accounts.</p><div className="mt-6 space-y-3">{[["email", "Super admin email", "email"], ["password", "Super admin password", "password"]].map(([key, label, type]) => <label key={key} className="block text-xs font-bold text-[#334155]">{label}<input required type={type} value={superAdmin[key]} onChange={(event) => setSuperAdmin((current) => ({ ...current, [key]: event.target.value }))} className="mt-1.5 w-full rounded-lg border border-[#dce4df] px-3 py-2.5 text-sm" /></label>)}</div><button disabled={busy} className="mt-5 w-full rounded-lg bg-[#087442] px-4 py-3 text-sm font-bold text-white">{busy ? "Signing in..." : "Continue"}</button><button type="button" onClick={onForgotPassword} className="mt-3 w-full text-sm font-bold text-[#087442] hover:underline">Forgot password?</button><button type="button" onClick={onBack} className="mt-3 w-full text-sm font-bold text-[#087442]">Back to login</button></form></main>;
  return <main className="min-h-screen bg-white px-4 py-8 sm:px-8"><div className="mx-auto max-w-5xl"><div className="flex items-center justify-between border-b border-[#edf0ed] pb-5"><div><Logo small subtitle="Super Admin Dashboard" /><h1 className="mt-5 text-2xl font-extrabold text-[#1e293b]">Super Admin Dashboard</h1><p className="mt-1 text-sm text-[#64748b]">Manage administrator accounts.</p></div><button onClick={() => setLogoutConfirmOpen(true)} className="text-sm font-bold text-[#087442]">Log out</button></div><div className="mt-6 grid gap-6 lg:grid-cols-[1fr_1.4fr]"><form onSubmit={submit} className="rounded-2xl border border-[#dfe7e1] p-5"><h2 className="text-base font-extrabold text-[#1e293b]">Create administrator</h2><div className="mt-4 space-y-3">{[["firstName", "First Name", "text"], ["lastName", "Last Name", "text"], ["email", "Email address", "email"], ["phone", "Phone number", "tel"], ["password", "Temporary password (optional)", "password"]].map(([key, label, type]) => <label key={key} className="block text-xs font-bold text-[#334155]">{label}<input required={key !== "phone" && key !== "password"} type={type} value={form[key]} onChange={(event) => setForm((current) => ({ ...current, [key]: event.target.value }))} className="mt-1.5 w-full rounded-lg border border-[#dce4df] px-3 py-2.5 text-sm" /></label>)}</div><div className="mt-4"><label className="block text-xs font-bold text-[#334155]">Verification code<div className="mt-1.5 flex gap-2"><input required inputMode="numeric" maxLength={6} value={verificationCode} onChange={(event) => setVerificationCode(event.target.value.replace(/\\D/g, ""))} placeholder="Enter 6-digit code" className="min-w-0 flex-1 rounded-lg border border-[#dce4df] px-3 py-2.5 text-sm" /><button type="button" disabled={busy} onClick={submit} className="shrink-0 rounded-lg border border-[#087442] px-3 py-2 text-xs font-bold text-[#087442]">{codeSent ? "Resend Code" : "Send Code"}</button></div></label></div><button disabled={busy || !codeSent} className="mt-5 w-full rounded-lg bg-[#087442] px-4 py-3 text-sm font-bold text-white">{busy ? "Creating..." : "Create Administrator"}</button></form><section className="min-w-0 overflow-hidden rounded-2xl border border-[#dfe7e1] p-5"><h2 className="text-base font-extrabold text-[#1e293b]">Existing accounts</h2><div className="mt-2 max-h-[28rem] overflow-y-auto overscroll-contain pr-1">{admins.length === 0 ? <p className="mt-4 text-sm text-[#64748b]">No accounts found.</p> : admins.map((admin) => <div key={admin.uid} className="flex min-w-0 items-center justify-between gap-3 border-b border-[#edf0ed] py-3"><div className="min-w-0"><div className="truncate text-sm font-bold text-[#27352f]">{admin.fullName || "Administrator"}</div><div className="truncate text-xs text-[#64748b]">{admin.email}</div></div><span className="shrink-0 rounded-full bg-[#eef7f0] px-2 py-1 text-[11px] font-bold text-[#087442]">{admin.role}</span></div>)}</div></section></div></div>{logoutConfirmOpen && <div className="fixed inset-0 z-50 grid place-items-center bg-[#143a28]/35 px-4" role="presentation"><div role="dialog" aria-modal="true" aria-labelledby="superadmin-logout-title" className="w-full max-w-sm rounded-xl border border-[#dfe7e1] bg-white p-6 shadow-xl"><h2 id="superadmin-logout-title" className="text-base font-extrabold text-[#1e293b]">Log out?</h2><p className="mt-2 text-sm text-[#64748b]">Are you sure you want to log out?</p><div className="mt-6 flex justify-end gap-2"><button type="button" onClick={() => setLogoutConfirmOpen(false)} className="rounded-lg border border-[#dfe7e1] px-4 py-2 text-xs font-bold text-[#334155]">Cancel</button><button type="button" onClick={onBack} className="rounded-lg bg-[#dc2626] px-4 py-2 text-xs font-bold text-white">Log out</button></div></div></div>}</main>;
}

function AdminBootstrapV2({ onBack, onForgotPassword }) {
  const [form, setForm] = useState({ firstName: "", lastName: "", email: "", phone: "", password: "" }); const [verificationCode, setVerificationCode] = useState(""); const [codeSent, setCodeSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const create = async (event) => { event.preventDefault(); setBusy(true); try { const password = form.password || `${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}A1!`; const response = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${firebaseApp.options.apiKey}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password, returnSecureToken: false }) }); const result = await response.json(); if (!response.ok) throw new Error(result.error?.message || "Unable to create administrator."); const fullName = `${form.firstName.trim()} ${form.lastName.trim()}`.trim(); await set(dbRef(firebaseDatabase, `users/${result.localId}`), { uid: result.localId, email: form.email.trim().toLowerCase(), fullName, firstName: form.firstName.trim(), lastName: form.lastName.trim(), phone: form.phone.trim(), role: "administrator", admin: true, memberSince: Date.now(), createdBy: firebaseAuth.currentUser?.uid || null }); toast.success("Administrator created", { description: `Temporary password: ${password}` }); setForm({ firstName: "", lastName: "", email: "", phone: "", password: "" }); } catch (error) { toast.error("Unable to create account", { description: error.message }); } finally { setBusy(false); } };
  return <main className="min-h-screen bg-white px-4 py-8 sm:px-8"><div className="mx-auto max-w-xl"><div className="flex items-center justify-between border-b border-[#edf0ed] pb-5"><div><Logo small /><h1 className="mt-5 text-2xl font-extrabold text-[#1e293b]">Admin Management</h1></div><button onClick={onBack} className="text-sm font-bold text-[#087442]">Log out</button></div><form onSubmit={create} className="mt-6 rounded-2xl border border-[#dfe7e1] p-5"><h2 className="text-base font-extrabold">Create administrator</h2><div className="mt-4 space-y-3">{[["firstName", "First name", "text"], ["lastName", "Last name", "text"], ["email", "Email address", "email"], ["phone", "Phone number", "tel"], ["password", "Temporary password (optional)", "password"]].map(([key, label, type]) => <label key={key} className="block text-xs font-bold text-[#334155]">{label}<input required={!['phone', 'password'].includes(key)} type={type} value={form[key]} onChange={(event) => setForm((current) => ({ ...current, [key]: event.target.value }))} className="mt-1.5 w-full rounded-lg border border-[#dce4df] px-3 py-2.5 text-sm" /></label>)}</div><div className="mt-4"><label className="block text-xs font-bold text-[#334155]">Verification code<div className="mt-1.5 flex gap-2"><input required inputMode="numeric" maxLength={6} value={verificationCode} onChange={(event) => setVerificationCode(event.target.value.replace(/\\D/g, ""))} placeholder="Enter 6-digit code" className="min-w-0 flex-1 rounded-lg border border-[#dce4df] px-3 py-2.5 text-sm" /><button type="button" disabled={busy} onClick={submit} className="shrink-0 rounded-lg border border-[#087442] px-3 py-2 text-xs font-bold text-[#087442]">{codeSent ? "Resend Code" : "Send Code"}</button></div></label></div><button disabled={busy || !codeSent} className="mt-5 w-full rounded-lg bg-[#087442] px-4 py-3 text-sm font-bold text-white">{busy ? "Creating..." : "Create Administrator"}</button></form></div></main>;
}

function Login({ onEnter, onForgotPassword, onSuperAdmin }) {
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
            <button type="button" onClick={onSuperAdmin} className="mt-4 block w-full text-center text-xs font-bold text-[#087442] hover:underline">Log in as Super Admin</button>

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
    return onAuthStateChanged(firebaseAuth, async (user) => {
      setAuthUser(user);
      let role = "";
      if (user && firebaseDatabase) {
        try {
          const profileSnapshot = await get(dbRef(firebaseDatabase, `users/${user.uid}`));
          role = String(profileSnapshot.val()?.role || "").toLowerCase().replace(/[\s_-]/g, "");
        } catch {
          role = "";
        }
      }
      setAuthReady(true);
      setPage((currentPage) => {
        if (user) {
          if (currentPage === "login" || currentPage === "forgot-password") {
            return role === "superadmin" ? "create-admin" : "dashboard";
          }
          return currentPage;
        }
        return currentPage === "reset-password" || currentPage === "create-admin" ? currentPage : "login";
      });
    });
  }, []);
  useEffect(() => {
    document.title = page === "create-admin" ? "SlopeSense Super Admin Dashboard" : "SlopeSense BDRRMC Dashboard";
  }, [page]);
  useEffect(() => {
    let active = true;
    if (!authUser) { setIsAdmin(false); return undefined; }
    const profileRef = dbRef(firebaseDatabase, `users/${authUser.uid}`);
    const unsubscribe = onValue(profileRef, (snapshot) => {
      const profile = snapshot.val() || {};
      const role = String(profile.role || "").toLowerCase().replace(/[\s_-]/g, "");
      const isSuperAdmin = role === "superadmin";
      setIsAdmin(!isSuperAdmin && (profile.admin === true || ["admin", "administrator", "bdrrmc"].includes(role)));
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
      const firstName = account.firstName?.trim() || "";
      const lastName = account.lastName?.trim() || "";
      const storedName = [firstName, lastName].filter(Boolean).join(" ");
      const fullName = storedName || account.fullName?.trim() || account.displayName?.trim() || authUser.displayName?.trim() || "BDRRMC Admin";

      setProfile((previous) => ({
        ...previous,
        firstName,
        lastName,
        fullName,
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
        firstName: "",
        lastName: "",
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
  const [liveSensorHistory, setLiveSensorHistory] = useState({ soil: [], rain: [], tilt: [], vibration: [] });
  const lastLiveHistorySignatureRef = useRef({});
  const [dashboardIncidentReports, setDashboardIncidentReports] = useState([]);
  const [highlightedReportId, setHighlightedReportId] = useState(null);
  const [userMap, setUserMap] = useState({});
  // Do not hydrate notifications from a shared browser key: that can leak one
  // administrator's device alerts into the next account that signs in.
  const [notifications, setNotifications] = useState([]);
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
      setPairedDevices([]);
      setSelectedDeviceId("");
      setLiveSensors({});
      setLiveNotificationCount(0);
      return undefined;
    }

    return onValue(dbRef(firebaseDatabase, "monitoringDevices"), (snapshot) => {
      const devices = snapshot.val() ?? {};
      const nextPairedDevices = Object.values(devices).filter((device) => device?.pairingStatus === "paired" && (device?.pairedByUid === authUser.uid || device?.pairedByEmail === authUser.email));
      setPairedDevices(nextPairedDevices);
      setHasPairedDevice(nextPairedDevices.length > 0);
      setSelectedDeviceId((previous) => nextPairedDevices.some((device) => device.deviceId === previous) ? previous : (nextPairedDevices[0]?.deviceId || ""));
    }, () => { setPairedDevices([]); setHasPairedDevice(false); setSelectedDeviceId(""); setLiveSensors({}); setLiveNotificationCount(0); });
  }, [authUser]);

  useEffect(() => {
    if (!firebaseDatabase) return undefined;
    const configPath = selectedDeviceId ? `sensorConfig/${selectedDeviceId}` : "sensorConfig";
    return onValue(dbRef(firebaseDatabase, configPath), (snapshot) => {
      const value = snapshot.val() ?? {};
      setSensorThresholds({
        soilAdvisory: Number(value.soil?.advisory ?? defaultSensorThresholds.soilAdvisory), soilWarning: Number(value.soil?.warning ?? defaultSensorThresholds.soilWarning), soilEvacuation: Number(value.soil?.evacuation ?? defaultSensorThresholds.soilEvacuation),
        soilDryRaw: hasNumericReading(value.soil?.dryRaw) ? Number(value.soil.dryRaw) : undefined,
        soilWetRaw: hasNumericReading(value.soil?.wetRaw) ? Number(value.soil.wetRaw) : undefined,
        rainAdvisory: normalizeRainThreshold(value.rain?.advisory, defaultSensorThresholds.rainAdvisory), rainTrigger: normalizeRainThreshold(value.rain?.trigger ?? value.rain?.warning, defaultSensorThresholds.rainTrigger), rainEvacuation: normalizeRainThreshold(value.rain?.evacuation, defaultSensorThresholds.rainEvacuation),
        rainDryRaw: hasNumericReading(value.rain?.dryRaw) ? Number(value.rain.dryRaw) : defaultSensorThresholds.rainDryRaw,
        rainWetRaw: hasNumericReading(value.rain?.wetRaw) ? Number(value.rain.wetRaw) : defaultSensorThresholds.rainWetRaw,
        tiltAdvisory: Number(value.tilt?.advisory ?? defaultSensorThresholds.tiltAdvisory), tiltWarning: Number(value.tilt?.warning ?? defaultSensorThresholds.tiltWarning), tiltEvacuation: Number(value.tilt?.evacuation ?? defaultSensorThresholds.tiltEvacuation),
        vibrationAdvisory: Number(value.vibration?.advisory ?? defaultSensorThresholds.vibrationAdvisory), vibrationWarning: Number(value.vibration?.warning ?? defaultSensorThresholds.vibrationWarning), vibrationEvacuation: Number(value.vibration?.evacuation ?? defaultSensorThresholds.vibrationEvacuation),
        vibrationEnabled: value.vibration?.enabled !== false,
        vibrationAlertLevel: value.vibration?.alertLevel ?? defaultSensorThresholds.vibrationAlertLevel,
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
    // Notifications are account-specific; never carry alert history into another login.
    setNotifications([]);
    setLiveNotificationCount(0);
    sensorAlertActiveRef.current = false;
    lastAlertRef.current = null;
    try {
      localStorage.removeItem("slopesense-app-notifications");
      localStorage.removeItem(LAST_SENSOR_ALERT_KEY);
    } catch {
      // Ignore storage failures.
    }
  }, [authUser?.uid]);

  useEffect(() => {
    const clockInterval = window.setInterval(() => setCurrentDateTime(new Date()), 1000);
    return () => window.clearInterval(clockInterval);
  }, []);

  useEffect(() => {
    if (!firebaseDatabase || !authUser) return undefined;

    const selectedDeviceIsPaired = pairedDevices.some((device) => device.deviceId === selectedDeviceId);
    if (!selectedDeviceId || !selectedDeviceIsPaired) {
      setLiveSensors({});
      setLiveNotificationCount(0);
      sensorAlertActiveRef.current = false;
      return undefined;
    }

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

      const liveEntriesToAppend = {};
      const liveSoilPct = getCalibratedSoilPercent(nextSensors.soil, sensorThresholds);
      if (
        Object.keys(nextSensors.soil).length > 0 &&
        liveSoilPct !== null &&
        liveSoilPct >= sensorThresholds.soilAdvisory
      ) {
        const ts = nextSensors.soil.updatedAt || Date.now();
        const sig = `${selectedDeviceId}|${liveSoilPct}|${ts}`;
        if (lastLiveHistorySignatureRef.current.soil !== sig) {
          lastLiveHistorySignatureRef.current.soil = sig;
          liveEntriesToAppend.soil = {
            deviceId: selectedDeviceId,
            timestamp: ts,
            moisturePercent: liveSoilPct,
            level: nextSensors.soil.level,
          };
        }
      }
      const liveRainPct = getCalibratedRainPercent(nextSensors.rain, sensorThresholds);
      if (
        Object.keys(nextSensors.rain).length > 0 &&
        ((liveRainPct !== null && liveRainPct >= sensorThresholds.rainAdvisory) || String(nextSensors.rain.level).toLowerCase() !== "dry")
      ) {
        const ts = nextSensors.rain.updatedAt || Date.now();
        const sig = `${selectedDeviceId}|${liveRainPct ?? nextSensors.rain.rawValue}|${ts}`;
        if (lastLiveHistorySignatureRef.current.rain !== sig) {
          lastLiveHistorySignatureRef.current.rain = sig;
          liveEntriesToAppend.rain = {
            deviceId: selectedDeviceId,
            timestamp: ts,
            rawValue: Number(nextSensors.rain.rawValue ?? 0),
            rainPercent: liveRainPct ?? undefined,
            level: nextSensors.rain.level,
          };
        }
      }
      if (Object.keys(nextSensors.tilt).length > 0 && nextSensors.tilt.tiltDetected) {
        const ts = nextSensors.tilt.updatedAt || Date.now();
        const sig = `${selectedDeviceId}|${nextSensors.tilt.tiltChange}|${Boolean(nextSensors.tilt.tiltDetected)}|${ts}`;
        if (lastLiveHistorySignatureRef.current.tilt !== sig) {
          lastLiveHistorySignatureRef.current.tilt = sig;
          liveEntriesToAppend.tilt = {
            deviceId: selectedDeviceId,
            timestamp: ts,
            tiltDetected: true,
            tiltChange: Number(nextSensors.tilt.tiltChange ?? 0),
          };
        }
      }
      if (Object.keys(nextSensors.vibration).length > 0 && !isSensorOffline(nextSensors.vibration)) {
        const detected = Boolean(nextSensors.vibration.vibrationDetected);
        const ts = nextSensors.vibration.updatedAt || nextSensors.vibration.lastSeenAt || Date.now();
        const sig = `${selectedDeviceId}|${detected}|${ts}`;
        if (lastLiveHistorySignatureRef.current.vibration !== sig && (detected || lastLiveHistorySignatureRef.current.vibration)) {
          lastLiveHistorySignatureRef.current.vibration = sig;
          liveEntriesToAppend.vibration = {
            deviceId: selectedDeviceId,
            timestamp: ts,
            vibrationDetected: detected,
          };
        }
      }
      if (Object.keys(liveEntriesToAppend).length > 0) {
        setLiveSensorHistory((previous) => ({
          soil: liveEntriesToAppend.soil ? [...(previous.soil ?? []), liveEntriesToAppend.soil].slice(-200) : (previous.soil ?? []),
          rain: liveEntriesToAppend.rain ? [...(previous.rain ?? []), liveEntriesToAppend.rain].slice(-200) : (previous.rain ?? []),
          tilt: liveEntriesToAppend.tilt ? [...(previous.tilt ?? []), liveEntriesToAppend.tilt].slice(-200) : (previous.tilt ?? []),
          vibration: liveEntriesToAppend.vibration ? [...(previous.vibration ?? []), liveEntriesToAppend.vibration].slice(-200) : (previous.vibration ?? []),
        }));
      }

      const calibratedSoilPercent = getCalibratedSoilPercent(nextSensors.soil, sensorThresholds);
      const soilTriggered = Object.keys(nextSensors.soil).length > 0 && calibratedSoilPercent !== null && calibratedSoilPercent >= sensorThresholds.soilWarning;
      const calibratedRainPercent = getCalibratedRainPercent(nextSensors.rain, sensorThresholds);
      const rainTriggered = Object.keys(nextSensors.rain).length > 0 && ((calibratedRainPercent !== null && calibratedRainPercent >= sensorThresholds.rainAdvisory) || String(nextSensors.rain.level).toLowerCase() !== "dry");
      const tiltTriggered = Boolean(nextSensors.tilt.tiltDetected);
      const vibrationTriggered = sensorThresholds.vibrationEnabled !== false && Boolean(nextSensors.vibration.vibrationDetected);
      const alertCount = (soilTriggered ? 1 : 0) + (rainTriggered ? 1 : 0) + (tiltTriggered ? 1 : 0) + (vibrationTriggered ? 1 : 0);
      setLiveNotificationCount(alertCount);

      const alertMessage = [];
      if (soilTriggered) {
        alertMessage.push(`Soil moisture alert: ${calibratedSoilPercent}%`);
      }
      if (rainTriggered) {
        alertMessage.push(`Rain sensor detected: ${calibratedRainPercent !== null ? `${calibratedRainPercent}%` : `${nextSensors.rain.rawValue} ADC`}`);
      }
      if (tiltTriggered) {
        alertMessage.push("Tilt sensor detected movement");
      }
      if (vibrationTriggered) {
        alertMessage.push("Vibration sensor detected movement");
      }

      if (alertMessage.length > 0 && preferences.systemAlerts) {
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
  }, [addNotification, authUser, selectedDeviceId, pairedDevices, sensorThresholds, preferences.systemAlerts]);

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

      if (preferences.incidentUpdates && previousIncidentIdsRef.current.size > 0 && newReportIds.length > 0) {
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
  }, [addNotification, userMap, authUser, preferences.incidentUpdates]);

  if (!authReady && page !== "reset-password") return <div className="grid min-h-screen place-items-center bg-white text-sm font-semibold text-[#006b37]">Loading secure session…</div>;
  if (authUser && !isAdmin && page !== "login" && page !== "forgot-password" && page !== "reset-password" && page !== "create-admin") return <div className="grid min-h-screen bg-[#f6fbf7] p-6 text-center place-items-center"><div className="max-w-md rounded-2xl bg-white p-8 shadow-sm"><h1 className="text-xl font-extrabold text-[#27352f]">Administrator access required</h1><p className="mt-2 text-sm text-[#64748b]">This web dashboard is restricted to authorized SlopeSense administrators.</p><button className="mt-5 rounded-lg bg-[#087442] px-4 py-2 text-sm font-bold text-white" onClick={() => signOut(firebaseAuth)}>Sign out</button></div></div>;
  if (page === "reset-password") return <ResetPasswordAction onBackToLogin={() => { window.history.replaceState({}, "", "/"); setPage("login"); }} />;
  if (page === "login") return <Login onEnter={() => { localStorage.removeItem("slopesense-explicit-logout"); setPage("dashboard"); }} onForgotPassword={() => setPage("forgot-password")} onSuperAdmin={() => setPage("create-admin")} />;
  if (page === "create-admin") return <AdminBootstrap onBack={async () => { await signOut(firebaseAuth); setPage("login"); }} onForgotPassword={() => setPage("forgot-password")} />;
  if (page === "forgot-password") return <ForgotPassword onBack={() => setPage("login")} />;
  const [title, subtitle] = pageMeta[page];
  const displayedLiveSensors = hasPairedDevice ? liveSensors : {};
  const mergedSensorHistory = mergeSensorHistories(sensorHistory, liveSensorHistory);
  const displayedSensorHistory = hasPairedDevice
    ? filterHistoryForDevice(mergedSensorHistory, selectedDeviceId, pairedDevices.length <= 1)
    : {};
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
                    liveAlerts={buildLiveAlertsFromSensors(displayedLiveSensors, alertLocation, sensorThresholds)}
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
                    liveSensors={displayedLiveSensors}
                  />
                )}
                {page === "alerts" && (
                  <SimplifiedAlertsPage
                    liveSensors={displayedLiveSensors}
                    profile={profile}
                    sensorHistory={displayedSensorHistory}
                    setPage={setPage}
                    pairedDevices={pairedDevices}
                    selectedDeviceId={selectedDeviceId}
                    onSelectDeviceId={setSelectedDeviceId}
                    sensorThresholds={sensorThresholds}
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
                    currentUser={authUser}
                  />
                )}
                {page === "profile" && <ReferenceProfilePage profile={profile} setProfile={setProfile} preferences={preferences} setPreferences={setPreferences} currentUser={authUser} />}
              </motion.div>
            </AnimatePresence>
          </main>
        </div>
      </div>
      <SensorSettingsModal open={alertSettingsOpen} onClose={() => setAlertSettingsOpen(false)} pairedDevices={pairedDevices} selectedDeviceId={selectedDeviceId} liveSensors={displayedLiveSensors} />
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
