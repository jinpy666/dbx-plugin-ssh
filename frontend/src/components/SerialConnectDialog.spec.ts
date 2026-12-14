// @vitest-environment happy-dom
// SerialConnectDialog 组件测试（issue #363）：高速波特率预设（含 1500000）、
// 自定义任意整数波特率提交、越界/非法波特率阻止提交并给出错误提示。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import SerialConnectDialog from "./SerialConnectDialog.vue";

const q = <T extends HTMLElement>(selector: string) => document.body.querySelector<T>(selector);
const qa = <T extends HTMLElement>(selector: string) => Array.from(document.body.querySelectorAll<T>(selector));

function mountDialog(locale = "zh-CN") {
  return mount(SerialConnectDialog, {
    props: { locale, open: true },
    attachTo: document.body,
  });
}

async function setInputValue(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await flushPromises();
}

async function clickConnect() {
  const button = q<HTMLButtonElement>(".primary-button");
  expect(button, "连接按钮存在").toBeTruthy();
  button!.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true }));
  await flushPromises();
}

beforeEach(() => {
  localStorage.clear();
  (window as unknown as { dbxPlugin?: unknown }).dbxPlugin = {
    invoke: vi.fn(async (method: string) => (method === "serial/ports/list" ? { ports: ["/dev/ttyUSB0"] } : {})),
  };
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("SerialConnectDialog", () => {
  it("lists embedded high-speed presets including 1500000 and submits custom baud rates", async () => {
    const wrapper = mountDialog("zh-CN");
    await flushPromises();

    const presetValues = qa<HTMLOptionElement>("#serial-baud-options option").map((el) => el.value);
    expect(presetValues).toContain("1500000");
    expect(presetValues).toContain("921600");
    expect(presetValues).toContain("460800");
    expect(presetValues).toContain("2000000");

    const portInput = q<HTMLInputElement>('input[list="serial-port-options"]')!;
    const baudInput = q<HTMLInputElement>('input[list="serial-baud-options"]')!;
    await setInputValue(portInput, "/dev/ttyUSB0");
    await setInputValue(baudInput, "1500000");
    await clickConnect();

    expect(wrapper.emitted("connect")).toEqual([
      [
        {
          portName: "/dev/ttyUSB0",
          baudRate: 1500000,
          dataBits: "8",
          parity: "none",
          stopBits: "1",
          backspaceMode: "del",
        },
      ],
    ]);
    wrapper.unmount();
  });

  it("blocks invalid or out-of-range baud rate and clears error on valid custom input", async () => {
    const wrapper = mountDialog("zh-CN");
    await flushPromises();

    const portInput = q<HTMLInputElement>('input[list="serial-port-options"]')!;
    const baudInput = q<HTMLInputElement>('input[list="serial-baud-options"]')!;
    await setInputValue(portInput, "COM3");

    for (const bad of ["", "49", "4000001", "1500000abc", "115200.5"]) {
      await setInputValue(baudInput, bad);
      await clickConnect();
      expect(wrapper.emitted("connect"), `bad=${bad}`).toBeUndefined();
      expect(baudInput.getAttribute("aria-invalid")).toBe("true");
      expect(q(".serial-field-error")?.textContent).toContain("50");
      expect(q(".serial-field-error")?.textContent).toContain("4000000");
    }

    await setInputValue(baudInput, "74880");
    expect(q(".serial-field-error")).toBeNull();
    await clickConnect();
    expect(wrapper.emitted("connect")?.[0]?.[0]).toMatchObject({ portName: "COM3", baudRate: 74880 });
    wrapper.unmount();
  });
});
