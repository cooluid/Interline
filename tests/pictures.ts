/** Small PNGs shared by the fake backend and the picture tests. */
import type { ImageCopy } from "../src/api";

/** 40 × 30, opaque red. */
export const RED: ImageCopy = {
  data: "iVBORw0KGgoAAAANSUhEUgAAACgAAAAeCAYAAABe3VzdAAAAPUlEQVR4nO3OIREAIAAAMeIQgv5HK4iAfMTE/MZe8/xs1AFBwTogKFgHBAXrgKBgHRAUrAOCgnVAULAOvFxytConSUe7iwAAAABJRU5ErkJggg==",
  bytes: 118,
};

/** 60 × 20, translucent blue. */
export const BLUE: ImageCopy = {
  data: "iVBORw0KGgoAAAANSUhEUgAAADwAAAAUCAYAAADRA14pAAAAOUlEQVR4nO3PMQ0AMAwEscAJpqIrnMIKjEofD7efq8+7m6rfA8DAwMDAwMB7Ak4POD3g9IDTA05vAKT9+VlawY7BAAAAAElFTkSuQmCC",
  bytes: 114,
};
