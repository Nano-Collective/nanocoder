import {createContext, useContext, useEffect} from 'react';

/**
 * Lets a wizard step claim the Esc key. Ink hands every key to every mounted
 * `useInput`, so a step that gives Esc its own meaning has to say so, or the
 * surrounding wizard closes on the same key press.
 */
export const WizardEscapeContext = createContext<(hint: string | null) => void>(
	() => {},
);

/** Claim Esc while `hint` is set; the wizard footer shows it. */
export function useWizardEscape(hint: string | null): void {
	const claimEscape = useContext(WizardEscapeContext);
	useEffect(() => {
		claimEscape(hint);
		return () => claimEscape(null);
	}, [claimEscape, hint]);
}
