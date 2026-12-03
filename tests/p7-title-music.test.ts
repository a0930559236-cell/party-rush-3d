import { describe, expect, test } from "bun:test"
import { wantedTrack } from "../src/client/music"
import { SCREENS, TEMPLATE } from "../src/client/ui-template"

const wish = (patch: Partial<Parameters<typeof wantedTrack>[0]>) => ({
  menu: false,
  race: false,
  muted: false,
  hidden: false,
  ...patch,
})

describe("background music", () => {
  test("menus play the menu track, races the race track", () => {
    expect(wantedTrack(wish({ menu: true }))).toBe("menu")
    expect(wantedTrack(wish({ race: true }))).toBe("race")
    expect(wantedTrack(wish({}))).toBeNull()
  })

  test("a running race wins over a menu screen", () => {
    expect(wantedTrack(wish({ menu: true, race: true }))).toBe("race")
  })

  test("muted or hidden pages play nothing", () => {
    expect(wantedTrack(wish({ menu: true, muted: true }))).toBeNull()
    expect(wantedTrack(wish({ race: true, hidden: true }))).toBeNull()
  })
})

describe("title → modes → name flow", () => {
  test("the page opens on the title screen; every other screen starts hidden", () => {
    expect(SCREENS[0]).toBe("title")
    for (const screen of SCREENS) {
      const tag = TEMPLATE.match(new RegExp(`<section[^>]*data-screen="${screen}"[^>]*>`))?.[0]
      expect(tag).toBeDefined()
      expect(tag?.includes(" hidden")).toBe(screen !== "title")
    }
  })

  test("the main menu offers the four modes; name and room fields are on the next screen", () => {
    const menu = TEMPLATE.slice(
      TEMPLATE.indexOf('data-screen="start"'),
      TEMPLATE.indexOf('data-screen="player"'),
    )
    for (const mode of ["survival", "race", "trial", "online"]) {
      expect(menu).toContain(`data-mode="${mode}"`)
    }
    expect(menu).not.toContain('id="name-input"')
    const player = TEMPLATE.slice(
      TEMPLATE.indexOf('data-screen="player"'),
      TEMPLATE.indexOf('data-screen="outfit"'),
    )
    for (const id of ["name-input", "play-solo", "play-online", "room-input", "join-room"]) {
      expect(player).toContain(`id="${id}"`)
    }
  })

  test("the graphics tip recommends switching acceleration on, not a warning", () => {
    expect(TEMPLATE).not.toContain("畫面可能會很卡")
    expect(TEMPLATE).toContain("建議開啟瀏覽器的「圖形加速」")
  })
})
