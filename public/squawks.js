// Well-known transponder (squawk) codes and what they mean.
// level: "emg" = emergency, "warn" = special/notable, "info" = routine meaning
window.SQUAWKS = {
  "7500": { level: "emg",  name: "Hijack",                 desc: "Unlawful interference — aircraft is being hijacked." },
  "7600": { level: "emg",  name: "Radio failure",          desc: "Lost communications (NORDO). Crew can't talk to ATC." },
  "7700": { level: "emg",  name: "General emergency",      desc: "Declared emergency — medical, mechanical, fuel or other." },
  "7400": { level: "warn", name: "UAV lost link",          desc: "Unmanned aircraft has lost its control link." },
  "7777": { level: "warn", name: "Military intercept",     desc: "Active air-defence intercept operations (US)." },
  "1200": { level: "info", name: "VFR",                    desc: "Flying under visual flight rules, not talking to ATC (North America)." },
  "7000": { level: "info", name: "VFR",                    desc: "Conspicuity code — VFR flight (Europe / ICAO)." },
  "2000": { level: "info", name: "Entering controlled airspace", desc: "IFR flight not yet assigned a code (ICAO)." },
  "1000": { level: "info", name: "IFR (Mode S)",           desc: "IFR flight identified by Mode S — no discrete code needed." },
  "1202": { level: "info", name: "Glider",                 desc: "Glider not in contact with ATC (US)." },
  "1255": { level: "warn", name: "Firefighting",           desc: "Aircraft engaged in firefighting operations (US)." },
  "1277": { level: "warn", name: "Search & rescue",        desc: "Aircraft on a search and rescue mission (US)." },
  "4000": { level: "warn", name: "Military / special ops", desc: "Military aircraft on VFR or IFR in restricted/warning areas (US)." },
  "0000": { level: "warn", name: "Mode C/S malfunction",   desc: "Generic code — often a transponder setup issue." },
  "0033": { level: "warn", name: "Parachute drop",         desc: "Aircraft dropping parachutists (UK)." },
  "7001": { level: "info", name: "Low-level VFR",          desc: "Sudden military low-level climb-out (UK)." },
  "7010": { level: "info", name: "VFR circuit",            desc: "Operating in an aerodrome traffic circuit (UK)." },
  "0021": { level: "info", name: "VFR (low)",              desc: "VFR below 5,000 ft without ATC (Germany)." },
  "0022": { level: "info", name: "VFR (high)",             desc: "VFR above 5,000 ft without ATC (Germany)." },
  "5000": { level: "warn", name: "Military (NORAD)",       desc: "Military aircraft operating under NORAD." },
};

window.squawkInfo = function (code) {
  if (!code) return null;
  return window.SQUAWKS[code] || null;
};

window.EMERGENCY_SQUAWKS = new Set(["7500", "7600", "7700"]);

// ADS-B emitter categories
window.CATEGORIES = {
  A0: "No info", A1: "Light (< 15,500 lb)", A2: "Small (15.5–75k lb)", A3: "Large (75–300k lb)",
  A4: "High-vortex large (B757)", A5: "Heavy (> 300k lb)", A6: "High performance", A7: "Rotorcraft",
  B0: "No info", B1: "Glider / sailplane", B2: "Lighter-than-air", B3: "Parachutist", B4: "Ultralight",
  B6: "UAV / drone", B7: "Space vehicle",
  C0: "No info", C1: "Emergency vehicle", C2: "Service vehicle", C3: "Obstacle",
};

window.SOURCES = {
  adsb_icao: "ADS-B", adsb_icao_nt: "ADS-B (non-transponder)", adsr_icao: "ADS-R", tisb_icao: "TIS-B",
  adsc: "ADS-C (satellite)", mlat: "MLAT", other: "Other", mode_s: "Mode S", adsb_other: "ADS-B (anon)",
  adsr_other: "ADS-R (anon)", tisb_other: "TIS-B (anon)", tisb_trackfile: "TIS-B trackfile",
};
