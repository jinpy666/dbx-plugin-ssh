/** Docker 状态徽标 class：已知状态着色，未知状态走中性灰。
 *
 * 从 DockerContainerList 抽出，列表与详情页头共用同一套状态色。
 */
export function dockerStateClass(state: string): string {
  const known = ["running", "exited", "paused", "created", "restarting", "dead", "removing"];
  return known.includes(state) ? `docker-state-${state}` : "docker-state-unknown";
}
