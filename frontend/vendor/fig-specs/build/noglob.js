//#region fig-autocomplete/src/noglob.ts
var completionSpec = {
	name: "noglob",
	description: "ZSH pre-command modifier that disables glob expansion",
	hidden: true,
	args: { isCommand: true }
};
//#endregion
export { completionSpec as default };
