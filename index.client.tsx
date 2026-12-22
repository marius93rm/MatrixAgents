import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { AgentBoardScreen } from "./client/agent-board";
import { matrixIcon } from "./client/matrix-icon";

function AgentBoardItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon={matrixIcon}
      label="Matrix"
      active={currentScreen?.screenId === "board"}
      onPress={() => openScreen({ screenId: "board" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const removeScreen = client.addScreen({
    id: "board",
    title: "Matrix",
    Component: AgentBoardScreen,
  });
  const removeSidebarItem = client.addSidebarHeaderItem({
    id: "board",
    title: "Matrix",
    Component: AgentBoardItem,
  });

  return () => {
    removeSidebarItem();
    removeScreen();
  };
}
