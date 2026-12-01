//#region fig-autocomplete/src/-.ts
var completionSpec = {
	name: "-",
	description: "ZSH pre-command modifier that prepends a '-' to the argv[0] string",
	hidden: true,
	args: { isCommand: true }
};
//#endregion
export { completionSpec as default };
