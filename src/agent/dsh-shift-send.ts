// Browser interfaces used by this client bundle. The host build targets Node.
type ModifierEvent = { shiftKey: boolean; preventDefault(): void; stopPropagation(): void };
type Events = {
    addEventListener(name: string, callback: (event: ModifierEvent) => void): void;
    removeEventListener(name: string, callback: (event: ModifierEvent) => void): void;
};
export type ComposerElement = Events & {
    closest(selector: string): ComposerElement | null;
    querySelector(selector: string): ComposerButton | null;
};
type ComposerButton = ComposerElement & {
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
    removeAttribute(name: string): void;
    cloneNode(deep: boolean): ComposerButton;
    remove(): void;
    after(button: ComposerButton): void;
    style: { display: string };
    title: string;
    disabled: boolean;
    isConnected: boolean;
};
declare const window: Events;
declare const document: Events & { hidden: boolean };
declare const MutationObserver: new (cb: () => void) => {
    observe(el: ComposerElement, config: object): void;
    disconnect(): void;
};
// A disabled native button does not receive click events. Show its enabled
// twin in exactly the same seat only while the modifier and host gates hold.
export function bindShiftSend(
    card: ComposerElement,
    eligible: () => boolean,
    send: () => Promise<void>,
    report: (text: string) => void,
) {
    let shift = false,
        pending = false,
        disposed = false;
    let native: ComposerButton | undefined,
        twin: ComposerButton | undefined,
        display = "";
    const restore = () => {
        twin?.remove();
        if (native) native.style.display = display;
        native = twin = undefined;
    };
    function sync() {
        const button = card.querySelector("button[aria-busy]:not([aria-haspopup])");
        if (
            !shift ||
            pending ||
            !button ||
            button.getAttribute("aria-busy") !== "false" ||
            !eligible() ||
            !card.querySelector('[contenteditable="true"]') ||
            button.querySelector("rect")
        ) {
            restore();
            return;
        }
        if (button === native && twin?.isConnected) return;
        restore();
        native = button;
        display = button.style.display;
        twin = button.cloneNode(true) as ComposerButton;
        twin.removeAttribute("id");
        twin.removeAttribute("aria-busy");
        twin.setAttribute("aria-label", "Continue without a message");
        twin.title = "Continue without a message";
        twin.disabled = false;
        twin.addEventListener("mousedown", (e) => e.preventDefault());
        twin.addEventListener("click", async (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!e.shiftKey || !eligible() || pending) return;
            pending = true;
            restore();
            try {
                await send();
            } catch (error) {
                report(error instanceof Error ? error.message : String(error));
            } finally {
                pending = false;
                if (!disposed) sync();
            }
        });
        button.after(twin);
        button.style.display = "none";
    }
    const keys = (e: ModifierEvent) => {
        shift = e.shiftKey;
        sync();
    };
    const reset = () => {
        shift = false;
        sync();
    };
    const visibility = () => {
        if (document.hidden) reset();
    };
    const observer = new MutationObserver(sync);
    observer.observe(card, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["aria-busy", "disabled", "contenteditable"],
    });
    window.addEventListener("keydown", keys);
    window.addEventListener("keyup", keys);
    card.addEventListener("pointermove", keys);
    window.addEventListener("blur", reset);
    document.addEventListener("visibilitychange", visibility);
    return () => {
        disposed = true;
        observer.disconnect();
        window.removeEventListener("keydown", keys);
        window.removeEventListener("keyup", keys);
        card.removeEventListener("pointermove", keys);
        window.removeEventListener("blur", reset);
        document.removeEventListener("visibilitychange", visibility);
        restore();
    };
}
