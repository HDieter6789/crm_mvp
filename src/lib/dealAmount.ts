// Upper bound for Deal.amount (#89). Deal.amount is a float8 column; without a
// limit two won deals of 1e308 overflowed SUM() in dashboard.stats and broke
// the dashboard for every user. Shared by the deal router (validation), the
// dashboard aggregation (legacy rows above it are ignored) and the deal form.
export const DEAL_AMOUNT_MAX = 1e12;

/** "1.000.000.000.000" – the limit as shown in the UI and error messages. */
export const DEAL_AMOUNT_MAX_LABEL = new Intl.NumberFormat("de-DE").format(DEAL_AMOUNT_MAX);
