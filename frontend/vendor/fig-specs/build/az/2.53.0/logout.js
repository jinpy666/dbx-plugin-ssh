//#region fig-autocomplete/src/az/2.53.0/logout.ts
var completion = {
	name: "logout",
	description: "Log out to remove access to Azure subscriptions",
	options: [{
		name: "--username",
		description: "Account user, if missing, logout the current active account",
		args: { name: "username" }
	}]
};
//#endregion
export { completion as default };
