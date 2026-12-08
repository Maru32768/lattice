// Vocabulary query keys and queryOptions (design-review §44 D2, slice 1a).
// Components call `useQuery(vocabListQueryOptions())` directly without 1-line wrapper hooks;
// the query waits on the window's subscription gate automatically so initial reads cannot outrun `data-changed`.
import { queryOptions } from "@tanstack/react-query";
import { api, type VocabEntry } from "../api.ts";
import { waitForDataSync } from "./gate.ts";

export const EMPTY_VOCAB: VocabEntry[] = [];

export const vocabKeys = {
  all: ["vocab"] as const,
  list: () => [...vocabKeys.all, "list"] as const,
};

export const vocabListQueryOptions = () =>
  queryOptions({
    queryKey: vocabKeys.list(),
    queryFn: async () => {
      await waitForDataSync();
      return api.vocabList();
    },
  });
