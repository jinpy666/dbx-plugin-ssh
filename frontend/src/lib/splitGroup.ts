/** #327 多连接分屏组上限：含主窗格共 20 个连接（issue 用户明确诉求）。
 * 独立小模块：监控面板（选择侧校验）与工作台（useSplitPanes 配额）共用，
 * 监控面板 bundle 不必为一个常量引入终端相关依赖。 */
export const SPLIT_GROUP_MAX = 20;
