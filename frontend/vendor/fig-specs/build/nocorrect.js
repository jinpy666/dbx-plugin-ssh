//#region fig-autocomplete/src/nocorrect.ts
var completionSpec = {
	name: "nocorrect",
	description: "ZSH pre-command modifier that disables correction",
	hidden: true,
	args: { isCommand: true }
};
//#endregion
export { completionSpec as default };
