//#region fig-autocomplete/src/tail.ts
var completionSpec = {
	name: "tail",
	description: "Display the last part of a file",
	args: {
		isVariadic: true,
		template: "filepaths"
	},
	options: [{
		name: "-f",
		description: "Wait for additional data to be appended"
	}, {
		name: "-r",
		description: "Display in reverse order"
	}]
};
//#endregion
export { completionSpec as default };
