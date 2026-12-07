// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import DockerLoadingBlock from "./DockerLoadingBlock.vue";

const t = (key: string) => key;

describe("DockerLoadingBlock", () => {
  it("renders the label through t() and announces itself", () => {
    const wrapper = mount(DockerLoadingBlock, {
      props: { t, labelKey: "docker.resourceLoading" },
    });
    expect(wrapper.text()).toContain("docker.resourceLoading");
    expect(wrapper.attributes("role")).toBe("status");
    expect(wrapper.attributes("aria-live")).toBe("polite");
    expect(wrapper.attributes("aria-label")).toBe("docker.resourceLoading");
    wrapper.unmount();
  });

  it("supports the compact variant used by dialogs", () => {
    const wrapper = mount(DockerLoadingBlock, {
      props: { t, labelKey: "docker.resourceLoading", compact: true },
    });
    expect(wrapper.classes()).toContain("is-compact");
    wrapper.unmount();
  });
});
