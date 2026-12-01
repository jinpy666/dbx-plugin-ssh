//#region fig-autocomplete/src/az/2.53.0/next.ts
var completion = {
	name: "next",
	description: "Recommend the possible next set of commands to take",
	options: [{
		name: ["--command", "-c"],
		description: "Specify this parameter will only recommend commands"
	}, {
		name: ["--scenario", "-s"],
		description: "Specify this parameter will only recommend E2E scenarios"
	}]
};
//#endregion
export { completion as default };
