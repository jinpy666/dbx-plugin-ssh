//#region fig-autocomplete/src/source.ts
var completionSpec = {
	name: "source",
	description: "Source files in shell",
	args: {
		isVariadic: true,
		name: "File to source",
		template: "filepaths"
	}
};
//#endregion
export { completionSpec as default };
