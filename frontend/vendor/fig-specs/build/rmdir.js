//#region fig-autocomplete/src/rmdir.ts
var completionSpec = {
	name: "rmdir",
	description: "Remove directories",
	args: {
		isVariadic: true,
		template: "folders"
	},
	options: [{
		name: "-p",
		description: "Remove each directory of path",
		isDangerous: true
	}]
};
//#endregion
export { completionSpec as default };
