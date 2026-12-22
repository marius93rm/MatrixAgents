import type { PluginServerContext } from "@getpaseo/plugin/server";
import { agentBoardSettings } from "./shared/board-settings";

export default function contribute(server: PluginServerContext) {
  server.registerSettings(agentBoardSettings);
  return () => {};
}
