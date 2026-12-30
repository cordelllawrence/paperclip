export function confirmationOnly(description?: string | null) {
  return /^Delivery: confirm-selection[ \t]*$/mu.test(description ?? "");
}

export const confirmationInstructions =
  "Confirm the single board selection only. Do not write a document. Set the finish summary exactly to Confirmed: <selected option label> (without brackets).";
