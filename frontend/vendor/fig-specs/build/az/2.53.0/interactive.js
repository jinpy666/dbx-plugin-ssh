//#region fig-autocomplete/src/az/2.53.0/interactive.ts
var completion = {
	name: "interactive",
	description: "Start interactive mode. Installs the Interactive extension if not installed already",
	options: [{
		name: ["--style", "-s"],
		description: "The colors of the shell",
		args: {
			name: "style",
			suggestions: [
				"bg",
				"br",
				"contrast",
				"default",
				"grey",
				"halloween",
				"neon",
				"none",
				"pastel",
				"primary",
				"purple",
				"quiet"
			]
		}
	}, {
		name: "--update",
		description: "Update the Interactive extension to the latest available",
		args: { name: "update" }
	}]
};
//#endregion
export { completion as default };
