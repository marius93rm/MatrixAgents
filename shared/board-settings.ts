import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const agentBoardSettings = defineSettings({
  id: "board",
  scope: "host",
  version: 1,
  schema: z.object({
    columns: z
      .array(
        z.object({
          agentId: z.string(),
          workspaceId: z.string(),
          projectId: z.string(),
          title: z.string().optional(),
        }),
      )
      .default([]),
  }),
});
