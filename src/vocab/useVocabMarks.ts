// Client preference controlling whether saved vocabulary words are underlined in the Reader.
import { readPref, savePref, useSynced } from "../lib/prefs";

const MARKS_KEY = "lattice.vocabMarks";
const loadMarks = () => readPref(MARKS_KEY) !== "off";

export function useVocabMarks() {
  const [marksOn, setMarksOn] = useSynced(MARKS_KEY, loadMarks);
  const setMarks = (on: boolean) => {
    setMarksOn(on);
    savePref(MARKS_KEY, on ? "on" : "off");
    // Sync other Readers/views in the same window immediately, as typography.ts does.
    window.dispatchEvent(new StorageEvent("storage", { key: MARKS_KEY }));
  };
  return [marksOn, setMarks] as const;
}
