//#region fig-autocomplete/src/dotnet/dotnet-help.ts
var completionSpec = {
	name: "help",
	description: "The dotnet help command opens up the reference page for more detailed information about the specified command at docs.microsoft.com",
	args: {
		name: "command",
		description: "Name of the .NET CLI command"
	}
};
//#endregion
export { completionSpec as default };
