//#region fig-autocomplete/src/sw_vers.ts
var completionSpec = {
	name: "sw_vers",
	description: "Print macOS version information",
	options: [
		{
			name: "-productName",
			description: "Print product name"
		},
		{
			name: "-productVersion",
			description: "Print product version"
		},
		{
			name: "-buildVersion",
			description: "Print build version"
		}
	]
};
//#endregion
export { completionSpec as default };
