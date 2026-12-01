//#region fig-autocomplete/src/vi.ts
var completionSpec = {
	name: "vi",
	description: "Vi[m] is an one of two powerhouse text editors in the Unix world, the other being EMACS",
	args: { template: "filepaths" },
	options: [{
		name: ["-h", "--help"],
		description: "Print help message for vi and exit"
	}]
};
//#endregion
export { completionSpec as default };
