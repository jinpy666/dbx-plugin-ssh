//#region fig-autocomplete/src/heroku/shared.ts
var getAppGenerator = {
	script: [
		"heroku",
		"apps",
		"--all",
		"--json"
	],
	cache: { strategy: "stale-while-revalidate" },
	scriptTimeout: 15e3,
	postProcess: function(out) {
		try {
			return JSON.parse(out).map((app) => {
				return {
					name: app.name,
					description: app.name,
					icon: "https://www.herokucdn.com/favicon.ico"
				};
			});
		} catch (e) {
			return [];
		}
	}
};
var shared_default = {};
//#endregion
export { shared_default as default, getAppGenerator };
