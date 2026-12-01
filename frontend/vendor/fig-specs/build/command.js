//#region fig-autocomplete/src/command.ts
var completionSpec = {
	name: "command",
	description: "Run an external command",
	options: [{
		name: "-v",
		description: "Print the location of the command"
	}],
	args: { isCommand: true }
};
//#endregion
export { completionSpec as default };
