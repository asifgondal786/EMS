require('./config');
// Local-day helpers. Timestamps are stored in UTC (ISO); "a day" is the organization's local day.
// Default offset is Pakistan Standard Time (UTC+5). Override with TZ_OFFSET_MIN.
const OFFSET_MIN = Number(process.env.TZ_OFFSET_MIN !== undefined ? process.env.TZ_OFFSET_MIN : 300);
const localDay = (iso) => new Date(Date.parse(iso) + OFFSET_MIN * 60000).toISOString().slice(0, 10);
const todayLocal = () => localDay(new Date().toISOString());
const dayRange = (day) => {
  const start = Date.parse(day + 'T00:00:00Z') - OFFSET_MIN * 60000;
  return [new Date(start).toISOString(), new Date(start + 86400000).toISOString()];
};
const addDays = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
module.exports = { OFFSET_MIN, localDay, todayLocal, dayRange, addDays };
