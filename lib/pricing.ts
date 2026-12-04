// Equivalent paid-tier prices, USD per 1M tokens.
// Used ONLY for the "equivalent cost" KPI. Your real cost on the free tier is $0.
//
// Set this to match GEMINI_MODEL in lib/config.ts and verify the numbers at
// https://ai.google.dev/gemini-api/docs/pricing before quoting them anywhere.
//
// Reference points (as listed by third-party trackers; confirm on Google's page):
//   gemini-3-flash-preview  -> input $0.50,  output $3.00
//   gemini-3.5-flash        -> input $1.50,  output $9.00
export const PRICING = {
  model: "gemini-3-flash-preview",
  inputPerMillion: 0.5,
  outputPerMillion: 3.0,
};
