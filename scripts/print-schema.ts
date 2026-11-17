import {
  ClassificationBatch,
  ReviewClassification,
  toGeminiSchema,
} from "../lib/schema";

console.log(JSON.stringify(toGeminiSchema(ClassificationBatch), null, 2));

const validSample = {
  reviewId: "1234567890",
  category: "crash",
  severity: 5,
  component: "auth_account",
  summary: "The app crashes every time the user tries to sign in.",
  quote: "it crashes every time I try to log in",
};

const validResult = ReviewClassification.safeParse(validSample);
console.log(
  "\nValid sample:",
  validResult.success
    ? "PASS"
    : JSON.stringify(validResult.error.flatten().fieldErrors),
);

const invalidResult = ReviewClassification.safeParse({
  ...validSample,
  severity: 9,
});
console.log(
  "Invalid sample (severity 9):",
  invalidResult.success ? "UNEXPECTED PASS" : "FAILED AS EXPECTED",
);
if (!invalidResult.success) {
  console.log(JSON.stringify(invalidResult.error.flatten().fieldErrors, null, 2));
}
