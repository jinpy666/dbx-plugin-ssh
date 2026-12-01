//#region fig-autocomplete/src/dirname.ts
var completionSpec = {
	name: "dirname",
	description: "Return directory portion of pathname",
	args: {
		name: "string",
		description: "String to operate on (typically filenames)",
		isVariadic: true,
		template: "filepaths"
	}
};
//#endregion
export { completionSpec as default };
