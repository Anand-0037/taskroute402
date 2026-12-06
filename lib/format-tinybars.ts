export function formatTinybars(amount: string) {
  const negative = amount.startsWith("-");
  const digits = (negative ? amount.slice(1) : amount).padStart(9, "0");
  const fractional = digits.slice(-8).replace(/0+$/, "");
  return (negative ? "−" : "") + digits.slice(0, -8) + (fractional ? "." + fractional : "") + " test HBAR";
}
