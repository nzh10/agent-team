import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, within } from "@testing-library/react";
import { Select } from "../src/ui/Select";
import { useManagedPopover } from "../src/ui/selectionOverlay";

function ControlledSelect({
  initial = "a",
  onChange,
}: {
  initial?: string;
  onChange?: (value: string) => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <Select
      ariaLabel="Choice"
      value={value}
      options={[
        { value: "a", label: "Alpha" },
        { value: "b", label: "Beta", disabled: true },
        { value: "c", label: "Gamma" },
      ]}
      onChange={(next) => {
        setValue(next);
        onChange?.(next);
      }}
    />
  );
}

function NestedInPopover({ onPick }: { onPick: (value: string) => void }) {
  const [parentOpen, setParentOpen] = useState(false);
  const [value, setValue] = useState("report_challenge");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const sync = useManagedPopover(panelRef, triggerRef, {
    restoreFocusOnEscape: true,
    onDismiss: () => setParentOpen(false),
  });
  return (
    <div>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          const next = !parentOpen;
          setParentOpen(next);
          sync(next);
        }}
      >
        Open parent
      </button>
      {parentOpen && (
        <div ref={panelRef} role="region" aria-label="Parent popover">
          <Select
            ariaLabel="Mode"
            value={value}
            options={[
              { value: "report_challenge", label: "Acceptance" },
              { value: "code_blind", label: "Code Blind" },
            ]}
            onChange={(next) => {
              setValue(next);
              onPick(next);
            }}
          />
        </div>
      )}
    </div>
  );
}

describe("Select primitive", () => {
  it("opens, skips disabled options on keyboard navigation, selects via Enter, and supports typeahead", () => {
    const onChange = vi.fn();
    const view = render(<ControlledSelect onChange={onChange} />);
    const trigger = view.getByRole("combobox", { name: "Choice" });
    expect(trigger.textContent).toBe("Alpha");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const listbox = document.getElementById(trigger.getAttribute("aria-controls") ?? "")!;
    // ArrowDown from Alpha skips disabled Beta and lands on Gamma.
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(within(listbox).getByRole("option", { name: "Gamma" }).hasAttribute("data-active")).toBe(
      true,
    );
    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("c");
    expect(trigger.textContent).toBe("Gamma");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    // Typeahead opens and targets Alpha, then Enter commits it.
    fireEvent.keyDown(trigger, { key: "a" });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("a");
    expect(trigger.textContent).toBe("Alpha");
  });

  it("ignores clicks on disabled options", () => {
    const onChange = vi.fn();
    const view = render(<ControlledSelect onChange={onChange} />);
    const trigger = view.getByRole("combobox", { name: "Choice" });
    fireEvent.click(trigger);
    const listbox = document.getElementById(trigger.getAttribute("aria-controls") ?? "")!;
    fireEvent.click(within(listbox).getByRole("option", { name: "Beta" }));
    expect(onChange).not.toHaveBeenCalled();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
  });

  it("closes only the nested Select on Escape and keeps parent popover open on option pick", () => {
    const onPick = vi.fn();
    const view = render(<NestedInPopover onPick={onPick} />);
    fireEvent.click(view.getByRole("button", { name: "Open parent" }));
    expect(view.getByRole("region", { name: "Parent popover" })).toBeTruthy();

    const trigger = view.getByRole("combobox", { name: "Mode" });
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    // First Escape closes only Select, parent popover stays open.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(view.getByRole("region", { name: "Parent popover" })).toBeTruthy();

    // Picking an option keeps parent popover open too.
    fireEvent.click(trigger);
    const listbox = document.getElementById(trigger.getAttribute("aria-controls") ?? "")!;
    fireEvent.click(within(listbox).getByRole("option", { name: "Code Blind" }));
    expect(onPick).toHaveBeenCalledWith("code_blind");
    expect(trigger.textContent).toBe("Code Blind");
    expect(view.getByRole("region", { name: "Parent popover" })).toBeTruthy();
  });
});
