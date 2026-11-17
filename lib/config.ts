const geminiModel = process.env.GEMINI_MODEL;

if (!geminiModel) {
  throw new Error(
    "GEMINI_MODEL is not set. Add it to .env.local, for example: GEMINI_MODEL=gemini-3.5-flash-lite",
  );
}

export const GEMINI_MODEL = geminiModel;
