// Standard text rates in USD per million tokens. Only applies when the provider omits billed USD.
// https://developers.openai.com/api/docs/pricing
// https://aistudio.google.com/docs/pricing#gemini-3.6-flash
export const aiPricing = {
	'openai/gpt-6-luna': { input: 0.10, cached: 0.01, output: 0.50, longContext: 272000, cacheWrite: 1.25 },
	'openai/gpt-6.1-terra': { input: 1, cached: 0.05, output: 5, longContext: 272000, cacheWrite: 1.25 },
	'google/gemini-3.6-flash': { input: 0.75, cached: 0.075, output: 3.75, change: { day: '2027-01-01', input: 1.50, cached: 0.15, output: 7.50 } },
};
