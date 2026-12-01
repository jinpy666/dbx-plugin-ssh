//#region fig-autocomplete/src/copyfile.ts
var completionSpec = {
	name: "copyfile",
	description: "Oh-My-Zsh plugin that copies the contents of a file to the clipboard",
	args: {
		name: "file",
		template: "filepaths"
	}
};
//#endregion
export { completionSpec as default };
