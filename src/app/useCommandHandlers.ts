import { useLayoutEffect, type RefObject } from "react";
import { commands } from "../shell/commands";
import { createCommandHandlers, createTargetResolver, type CommandContext } from "./commandHandlers";
import { IS_MAIN } from "./host";
import { workspaceStore } from "./workspace";

export function useCommandHandlers(cmdCtx: RefObject<CommandContext>) {
  useLayoutEffect(() => {
    const layout = () => workspaceStore.getState().layout;
    const unsubResolver = commands.setResolver(createTargetResolver(layout, (id) => cmdCtx.current.articleOf(id)));
    const unsubHandlers = commands.register(
      createCommandHandlers(() => cmdCtx.current, {
        layout,
        setLayout: (step) => workspaceStore.getState().setLayout(step),
        isMain: IS_MAIN,
      }),
    );
    return () => {
      unsubHandlers();
      unsubResolver();
    };
  }, [cmdCtx]);
}
