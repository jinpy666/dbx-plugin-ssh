//#region fig-autocomplete/src/for.ts
var completionSpec = {
	name: "for",
	description: "Perform a set of commands multiple times",
	args: [
		{ name: "var" },
		{ suggestions: ["in"] },
		{
			name: "values",
			isVariadic: true
		}
	]
};
//#endregion
export { completionSpec as default };
