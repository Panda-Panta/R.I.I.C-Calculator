/**
 * @vitest-environment jsdom
 *
 * Derivative work based on arknights-mower (PlanEditor.vue)
 * Original work Copyright (c) 2021 Nano
 * Licensed under the MIT License
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import BaseMap from './BaseMap.vue'
import { useRosterWorkbenchStore } from '../../workbench/store'
import { MOWER_OUTPUT_ROOM_IDS, type MowerRoomId, type MowerFacilityType } from '../../domain/roster'

const __dirname = dirname(fileURLToPath(import.meta.url))

describe('BaseMap.vue', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('renders narrow screen scroll wrapper and 980px plan-container with 3 column classes', () => {
    const wrapper = mount(BaseMap)
    const scrollWrapper = wrapper.find('.plan-scroll-wrapper')
    expect(scrollWrapper.exists()).toBe(true)

    const container = wrapper.find('.plan-container')
    expect(container.exists()).toBe(true)

    // Three columns: left_box, mid_box, right_box
    expect(wrapper.find('.left_box').exists()).toBe(true)
    expect(wrapper.find('.mid_box').exists()).toBe(true)
    expect(wrapper.find('.right_box').exists()).toBe(true)
  })

  it('renders exactly 19 cards including recycle and without gaming rooms', () => {
    const wrapper = mount(BaseMap)
    const cards = wrapper.findAll('.facility-card')
    expect(cards.length).toBe(19)

    const gamingCards = cards.filter((card) => {
      const roomId = card.attributes('data-room-id') || ''
      return roomId.includes('gaming')
    })
    expect(gamingCards.length).toBe(0)
  })

  it('renders exact card count, room ids, and size variant classes across columns', () => {
    const wrapper = mount(BaseMap)

    // Left column: 9 output rooms with size-output / facility-output
    const leftCards = wrapper.findAll('.left_box .facility-card')
    expect(leftCards.length).toBe(9)
    for (const id of MOWER_OUTPUT_ROOM_IDS) {
      const card = wrapper.find(`[data-room-id="${id}"]`)
      expect(card.exists()).toBe(true)
      expect(card.classes()).toContain('size-output')
    }

    // Mid column: central + 4 dorms with size-center / facility-center
    const midCards = wrapper.findAll('.mid_box .facility-card')
    expect(midCards.length).toBe(5)
    const midIds = ['central', 'dormitory_1', 'dormitory_2', 'dormitory_3', 'dormitory_4']
    for (const id of midIds) {
      const card = wrapper.find(`[data-room-id="${id}"]`)
      expect(card.exists()).toBe(true)
      expect(card.classes()).toContain('size-center')
    }

    // Right column: 5 support rooms with size-support / facility-support
    const rightCards = wrapper.findAll('.right_box .facility-card')
    expect(rightCards.length).toBe(5)
    const rightIds = ['meeting', 'factory', 'contact', 'train', 'recycle']
    for (const id of rightIds) {
      const card = wrapper.find(`[data-room-id="${id}"]`)
      expect(card.exists()).toBe(true)
      expect(card.classes()).toContain('size-support')
    }

    // Train room displays 协助位 and 训练位
    const trainCard = wrapper.find('[data-room-id="train"]')
    expect(trainCard.text()).toContain('协助位')
    expect(trainCard.text()).toContain('训练位')
  })

  it('keeps unbuilt recycle visible and selectable and renders assigned staff after building', async () => {
    const store = useRosterWorkbenchStore()
    const wrapper = mount(BaseMap)
    const card = wrapper.get('[data-room-id="recycle"]')
    expect(card.attributes('aria-label')).toContain('回收站')
    expect(card.text()).toContain('待建造')
    expect(card.attributes('draggable')).toBe('false')
    await card.trigger('click')
    expect(store.selectedRoomId).toBe('recycle')

    store.updateFacility('recycle', {
      level: 1,
      slots: [{ occupant: { kind: 'operator', operatorId: 'char_4232_hbound' }, groupId: null, replacements: [] }],
    })
    await wrapper.vm.$nextTick()
    expect(card.text()).toContain('回收站')
    expect(card.text()).not.toContain('待建造')
    expect(card.get('img').attributes('alt')).toBe('旅骨')
    expect(card.attributes('aria-selected')).toBe('true')
    wrapper.unmount()
  })

  it('renders product watermark URL correctly for manufacture and trading rooms', () => {
    const store = useRosterWorkbenchStore()
    store.workspace.mainPlan.facilities.room_1_1.type = 'manufacture'
    store.workspace.mainPlan.facilities.room_1_1.product = 'gold'
    store.workspace.mainPlan.facilities.room_3_1.type = 'trading'
    store.workspace.mainPlan.facilities.room_3_1.product = 'money'

    const wrapper = mount(BaseMap)
    const card1 = wrapper.find('[data-room-id="room_1_1"]')
    const watermark1 = card1.find('.product-bg')
    expect(watermark1.exists()).toBe(true)
    expect(watermark1.attributes('style')).toContain('/product/gold.png')

    const card2 = wrapper.find('[data-room-id="room_3_1"]')
    const watermark2 = card2.find('.product-bg')
    expect(watermark2.exists()).toBe(true)
    expect(watermark2.attributes('style')).toContain('/product/lmd.png')
  })

  it('renders known operator Chinese avatar path, Free avatar, and skips empty slots', () => {
    const store = useRosterWorkbenchStore()
    store.workspace.mainPlan.facilities.room_1_1.slots = [
      {
        occupant: { kind: 'operator', operatorId: 'char_102_texas' },
        groupId: 'A',
        replacements: [],
      },
      {
        occupant: { kind: 'free' },
        groupId: null,
        replacements: [],
      },
      {
        occupant: { kind: 'empty' },
        groupId: null,
        replacements: [],
      },
    ]

    const wrapper = mount(BaseMap)
    const card = wrapper.find('[data-room-id="room_1_1"]')
    const images = card.findAll('img')
    expect(images.length).toBe(2)

    const img1 = images[0]
    expect(img1).toBeDefined()
    const src1 = img1!.attributes('src') ?? ''
    expect(decodeURI(src1)).toContain('avatar/德克萨斯.webp')

    const img2 = images[1]
    expect(img2).toBeDefined()
    const src2 = img2!.attributes('src') ?? ''
    expect(src2).toContain('avatar/Free.webp')
  })

  it('supports compact text fallback when avatar fails to load without breaking size', async () => {
    const store = useRosterWorkbenchStore()
    store.workspace.mainPlan.facilities.room_1_1.slots = [
      {
        occupant: { kind: 'operator', operatorId: '未知干员X' },
        groupId: null,
        replacements: [],
      },
    ]

    const wrapper = mount(BaseMap)
    const card = wrapper.find('[data-room-id="room_1_1"]')
    const img = card.find('img')
    expect(img.exists()).toBe(true)

    await img.trigger('error')

    const fallback = card.find('.avatar-fallback')
    expect(fallback.exists()).toBe(true)
    expect(fallback.text()).toContain('未知干员X')
  })

  it('selects facility room via selectRoom method when card is clicked', async () => {
    const store = useRosterWorkbenchStore()
    store.selectRoom(null)
    expect(store.selectedRoomId).toBeNull()

    const wrapper = mount(BaseMap)
    const targetRoom: MowerRoomId = 'room_2_2'
    const card = wrapper.find(`[data-room-id="${targetRoom}"]`)
    await card.trigger('click')

    expect(store.selectedRoomId).toBe(targetRoom)
    expect(card.classes()).toContain('is-selected')
  })

  it('allows dragging and dropping between output rooms and calls swapOutputRooms swapping all content', async () => {
    const store = useRosterWorkbenchStore()
    store.workspace.mainPlan.facilities.room_1_1.type = 'manufacture'
    store.workspace.mainPlan.facilities.room_1_1.level = 3
    store.workspace.mainPlan.facilities.room_1_1.product = 'gold'
    store.workspace.mainPlan.facilities.room_1_1.slots = [
      {
        occupant: { kind: 'operator', operatorId: 'char_102_texas' },
        groupId: 'G1',
        replacements: [],
      },
    ]

    store.workspace.mainPlan.facilities.room_1_2.type = 'trading'
    store.workspace.mainPlan.facilities.room_1_2.level = 2
    store.workspace.mainPlan.facilities.room_1_2.product = 'money'
    store.workspace.mainPlan.facilities.room_1_2.slots = [
      {
        occupant: { kind: 'free' },
        groupId: 'G2',
        replacements: [],
      },
    ]

    const wrapper = mount(BaseMap)
    const card1 = wrapper.find('[data-room-id="room_1_1"]')
    const card2 = wrapper.find('[data-room-id="room_1_2"]')

    let transferData = ''
    await card1.trigger('dragstart', {
      dataTransfer: {
        setData: (_format: string, data: string) => {
          transferData = data
        },
      },
    })
    expect(transferData).toBe('room_1_1')

    await card2.trigger('drop', {
      dataTransfer: {
        getData: (_format: string) => transferData,
      },
    })

    expect(store.workspace.mainPlan.facilities.room_1_1.type).toBe('trading')
    expect(store.workspace.mainPlan.facilities.room_1_1.level).toBe(2)
    expect(store.workspace.mainPlan.facilities.room_1_1.product).toBe('money')
    expect(store.workspace.mainPlan.facilities.room_1_1.slots[0]?.occupant.kind).toBe('free')

    expect(store.workspace.mainPlan.facilities.room_1_2.type).toBe('manufacture')
    expect(store.workspace.mainPlan.facilities.room_1_2.level).toBe(3)
    expect(store.workspace.mainPlan.facilities.room_1_2.product).toBe('gold')
    expect(store.workspace.mainPlan.facilities.room_1_2.slots[0]?.occupant.kind).toBe('operator')
  })

  it('prevents non-output rooms from being draggable and rejects drops', async () => {
    const store = useRosterWorkbenchStore()
    const wrapper = mount(BaseMap)

    const centralCard = wrapper.find('[data-room-id="central"]')
    const trainCard = wrapper.find('[data-room-id="train"]')

    expect(centralCard.attributes('draggable')).toBe('false')
    expect(trainCard.attributes('draggable')).toBe('false')

    let transferData = ''
    await centralCard.trigger('dragstart', {
      dataTransfer: {
        setData: (_format: string, data: string) => {
          transferData = data
        },
      },
    })
    expect(transferData).toBe('')

    const origCentralType = store.workspace.mainPlan.facilities.central.type
    await centralCard.trigger('drop', {
      dataTransfer: {
        getData: () => 'room_1_1',
      },
    })
    expect(store.workspace.mainPlan.facilities.central.type).toBe(origCentralType)
  })

  it('scopes root wrapper with mower-base-map and styles.css scopes general selectors without global leak', () => {
    const wrapper = mount(BaseMap)
    const rootEl = wrapper.find('.mower-base-map')
    expect(rootEl.exists()).toBe(true)

    const cssPath = resolve(__dirname, '../../workbench/styles.css')
    const cssContent = readFileSync(cssPath, 'utf-8')

    // Scoped rules check
    expect(cssContent).toContain('.mower-base-map .outer')
    expect(cssContent).toContain('.mower-base-map .draggable')
    expect(cssContent).toContain('.mower-base-map .avatars')

    // Root facility card waiting must NOT have width: 100% or height: 100%
    // Only inner .waiting-box has 100%
    expect(cssContent).not.toMatch(/\.facility-card\.waiting[^{]*\{[^}]*width:\s*100%/)
    expect(cssContent).toMatch(/\.waiting-box[^{]*\{[^}]*width:\s*100%/)
    expect(cssContent).toMatch(/\.waiting-box[^{]*\{[^}]*height:\s*100%/)

    // Left output rooms have no margin (0), mid and right have margin 2px 3px
    expect(cssContent).toMatch(/\.size-output[^{]*\{[^}]*margin:\s*0/)
    expect(cssContent).toMatch(/\.size-center[^{]*\{[^}]*margin:\s*2px\s+3px/)
    expect(cssContent).toMatch(/\.size-support[^{]*\{[^}]*margin:\s*2px\s+3px/)
  })

  it('enforces fixed 533px non-shrinking left block and repeat(3, 175px) output cards in styles.css', () => {
    const cssPath = resolve(__dirname, '../../workbench/styles.css')
    const cssContent = readFileSync(cssPath, 'utf-8')

    // Left block fixed width 533px with flex-basis/non-shrink
    expect(cssContent).toMatch(/\.left_box[^{]*\{[^}]*width:\s*533px/)
    expect(cssContent).toMatch(/\.left_box[^{]*\{[^}]*min-width:\s*533px/)
    expect(cssContent).toMatch(/\.left_box[^{]*\{[^}]*flex:\s*0\s+0\s+533px/)
    expect(cssContent).toMatch(/\.left_box[^{]*\{[^}]*flex-shrink:\s*0/)

    // Left contain explicit repeat(3, 175px), 4px gap, and non-shrinking row
    expect(cssContent).toMatch(/\.left_contain[^{]*\{[^}]*grid-template-columns:\s*repeat\(3,\s*175px\)/)
    expect(cssContent).toMatch(/\.left_contain[^{]*\{[^}]*gap:\s*4px/)
    expect(cssContent).toMatch(/\.left_contain[^{]*\{[^}]*width:\s*533px/)
    expect(cssContent).toMatch(/\.left_contain[^{]*\{[^}]*min-width:\s*533px/)
    expect(cssContent).toMatch(/\.left_contain[^{]*\{[^}]*height:\s*76px/)
    expect(cssContent).toMatch(/\.left_contain[^{]*\{[^}]*min-height:\s*76px/)
    expect(cssContent).toMatch(/\.left_contain[^{]*\{[^}]*flex-shrink:\s*0/)

    // Output cards exact 175px x 76px non-shrinking
    expect(cssContent).toMatch(/\.size-output[^{]*\{[^}]*width:\s*175px/)
    expect(cssContent).toMatch(/\.size-output[^{]*\{[^}]*min-width:\s*175px/)
    expect(cssContent).toMatch(/\.size-output[^{]*\{[^}]*height:\s*76px/)
    expect(cssContent).toMatch(/\.size-output[^{]*\{[^}]*min-height:\s*76px/)
    expect(cssContent).toMatch(/\.size-output[^{]*\{[^}]*flex-shrink:\s*0/)

    expect(cssContent).toMatch(/\.left_box\s+\.facility-card[^{]*\{[^}]*width:\s*175px/)
    expect(cssContent).toMatch(/\.left_box\s+\.facility-card[^{]*\{[^}]*min-width:\s*175px/)
    expect(cssContent).toMatch(/\.left_box\s+\.facility-card[^{]*\{[^}]*height:\s*76px/)
    expect(cssContent).toMatch(/\.left_box\s+\.facility-card[^{]*\{[^}]*min-height:\s*76px/)
    expect(cssContent).toMatch(/\.left_box\s+\.facility-card[^{]*\{[^}]*flex-shrink:\s*0/)

    // Center and right card dimensions remain intact
    expect(cssContent).toMatch(/\.size-center[^{]*\{[^}]*width:\s*277px/)
    expect(cssContent).toMatch(/\.size-center[^{]*\{[^}]*height:\s*76px/)
    expect(cssContent).toMatch(/\.size-support[^{]*\{[^}]*width:\s*124px/)
    expect(cssContent).toMatch(/\.size-support[^{]*\{[^}]*height:\s*76px/)
  })

  it('implements role=button, tabindex=0, aria-label, aria-selected and Enter/Space selection on FacilityCard', async () => {
    const store = useRosterWorkbenchStore()
    store.selectRoom(null)
    const wrapper = mount(BaseMap)
    const card = wrapper.find('[data-room-id="room_1_1"]')

    expect(card.attributes('role')).toBe('button')
    expect(card.attributes('tabindex')).toBe('0')
    expect(card.attributes('aria-label')).toBeTruthy()
    expect(card.attributes('aria-selected')).toBe('false')

    // Enter triggers selection
    await card.trigger('keydown', { key: 'Enter' })
    expect(store.selectedRoomId).toBe('room_1_1')
    expect(card.attributes('aria-selected')).toBe('true')

    // Reset and test Space key
    store.selectRoom(null)
    await card.trigger('keydown', { key: ' ' })
    expect(store.selectedRoomId).toBe('room_1_1')
  })

  it('keys avatar error state by occupant identity and slot index, reloading when valid operator is swapped in', async () => {
    const store = useRosterWorkbenchStore()
    store.workspace.mainPlan.facilities.room_1_1.slots = [
      {
        occupant: { kind: 'operator', operatorId: 'invalid_op_1' },
        groupId: null,
        replacements: [],
      },
    ]

    const wrapper = mount(BaseMap)
    const card = wrapper.find('[data-room-id="room_1_1"]')
    const img = card.find('img')
    expect(img.exists()).toBe(true)

    // Trigger image error
    await img.trigger('error')
    expect(card.find('.avatar-fallback').exists()).toBe(true)

    // Now update occupant to valid operator
    store.workspace.mainPlan.facilities.room_1_1.slots = [
      {
        occupant: { kind: 'operator', operatorId: 'char_102_texas' },
        groupId: null,
        replacements: [],
      },
    ]
    await wrapper.vm.$nextTick()

    // New valid operator should re-render img and not be stuck in fallback
    const newImg = card.find('img')
    expect(newImg.exists()).toBe(true)
    expect(decodeURI(newImg.attributes('src') || '')).toContain('avatar/德克萨斯.webp')
    expect(card.find('.avatar-fallback').exists()).toBe(false)
  })

  it('prevents waiting output room from being dragged or accepting drop', async () => {
    const store = useRosterWorkbenchStore()
    // Make room_1_1 waiting (unbuilt)
    store.workspace.mainPlan.facilities.room_1_1.type = '' as unknown as MowerFacilityType
    // Make room_1_2 built
    store.workspace.mainPlan.facilities.room_1_2.type = 'manufacture'
    store.workspace.mainPlan.facilities.room_1_2.product = 'gold'

    const wrapper = mount(BaseMap)
    const waitingCard = wrapper.find('[data-room-id="room_1_1"]')
    const builtCard = wrapper.find('[data-room-id="room_1_2"]')

    expect(waitingCard.classes()).toContain('waiting')
    expect(waitingCard.attributes('draggable')).toBe('false')

    // Waiting card dragstart should do nothing
    let transferData = ''
    await waitingCard.trigger('dragstart', {
      dataTransfer: {
        setData: (_f: string, d: string) => {
          transferData = d
        },
      },
    })
    expect(transferData).toBe('')

    // Built card dragging and dropping onto waiting card must be rejected
    await builtCard.trigger('dragstart', {
      dataTransfer: {
        setData: (_f: string, d: string) => {
          transferData = d
        },
      },
    })
    expect(transferData).toBe('room_1_2')

    await waitingCard.trigger('drop', {
      dataTransfer: {
        getData: () => transferData,
      },
    })

    // room_1_1 should still be unbuilt waiting, room_1_2 still manufacture
    expect(store.workspace.mainPlan.facilities.room_1_1.type).toBe('')
    expect(store.workspace.mainPlan.facilities.room_1_2.type).toBe('manufacture')
  })

  it('preserves dorm slot positions and displays both shared-group color segments', () => {
    const store = useRosterWorkbenchStore()
    const dorm = store.workspace.mainPlan.facilities.dormitory_4
    dorm.slots[2] = {
      occupant: { kind: 'operator', operatorId: 'char_242_otter' },
      groupId: '烟火', replacements: ['Free'],
      groupBindings: [{ groupId: '自动化', replacements: ['Free'] }],
    }
    const wrapper = mount(BaseMap)
    const avatars = wrapper.find('[data-room-id="dormitory_4"]').findAll('.avatar-wrapper')
    expect(avatars).toHaveLength(5)
    expect(avatars[0]!.find('.avatar-empty').exists()).toBe(true)
    expect(avatars[2]!.get('img').attributes('style')).toContain('linear-gradient(to right')
    expect(avatars[2]!.get('img').attributes('style')).toContain('50%')
  })

  it('keeps the full board scrollable and exports the same unscaled element after resize', async ({ onTestFinished }) => {
    vi.stubGlobal('innerWidth', 480)
    onTestFinished(() => { vi.unstubAllGlobals() })
    const styles = document.createElement('style')
    styles.textContent = readFileSync(resolve(__dirname, '../../workbench/styles.css'), 'utf-8')
    document.head.append(styles)
    onTestFinished(() => styles.remove())

    const wrapper = mount(BaseMap, { attachTo: document.body })
    onTestFinished(() => wrapper.unmount())
    const board = wrapper.get<HTMLDivElement>('.plan-container').element
    const viewport = wrapper.get('.plan-scroll-wrapper').element
    expect(getComputedStyle(viewport).overflowX).toBe('auto')
    expect(board.parentElement).toBe(viewport)

    for (const width of [480, 1440, 720]) {
      vi.stubGlobal('innerWidth', width)
      window.dispatchEvent(new Event('resize'))
      await wrapper.vm.$nextTick()

      expect(wrapper.find('[data-test="base-map-zoom-bar"]').exists()).toBe(false)
      expect(wrapper.vm.outer).toBe(board)
      expect(getComputedStyle(board).width).toBe('980px')
      expect(getComputedStyle(board).marginLeft).toBe('auto')
      expect(getComputedStyle(board).marginRight).toBe('auto')
      expect(getComputedStyle(board).transform).not.toContain('scale')
      expect(board.querySelectorAll('.facility-card')).toHaveLength(19)
    }
  })
})
