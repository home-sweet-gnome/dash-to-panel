/*
 * This file is part of the Dash-To-Panel extension for Gnome 3
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 2 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

import Clutter from 'gi://Clutter'
import GLib from 'gi://GLib'
import GObject from 'gi://GObject'
import Graphene from 'gi://Graphene'
import St from 'gi://St'

import * as Main from 'resource:///org/gnome/shell/ui/main.js'
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js'
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js'
import { gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js'

import * as Utils from './utils.js'
import { DTP_EXTENSION, SETTINGS } from './extension.js'

const EXCLUDED_ROLES = new Set(['screenRecording', 'screenSharing'])

const ARROW_ICONS = {
  [St.Side.BOTTOM]: 'pan-up-symbolic',
  [St.Side.TOP]: 'pan-down-symbolic',
  [St.Side.LEFT]: 'pan-end-symbolic',
  [St.Side.RIGHT]: 'pan-start-symbolic',
}

function createTrayControlsBar(trayOverflow, styleClass) {
  let bar = new St.BoxLayout({ style_class: styleClass })

  let label = new St.Label({
    style_class: 'tray-overflow-label',
    x_expand: true,
    y_align: Clutter.ActorAlign.CENTER,
    text: _('System tray'),
  })

  let resetLabel = () => {
    label.text = trayOverflow._editMode
      ? _('Click icons to pin or hide')
      : _('System tray')
  }

  let editButton = new St.Button({
    style_class: 'tray-overflow-action-button button',
    toggle_mode: true,
    can_focus: true,
    track_hover: true,
    accessible_name: _('Pin or hide tray icons'),
    child: new St.Icon({
      icon_name: 'view-pin-symbolic',
      style_class: 'tray-overflow-action-icon',
    }),
  })
  editButton.connect('notify::checked', () =>
    trayOverflow.setEditMode(editButton.checked),
  )
  editButton.connect('enter-event', () => {
    label.text = _('Pin or hide tray icons')
  })
  editButton.connect('leave-event', resetLabel)

  let settingsButton = new St.Button({
    style_class: 'tray-overflow-action-button button',
    can_focus: true,
    track_hover: true,
    accessible_name: _('Tray overflow settings'),
    child: new St.Icon({
      icon_name: 'emblem-system-symbolic',
      style_class: 'tray-overflow-action-icon',
    }),
  })
  settingsButton.connect('clicked', () => trayOverflow.openSettings())
  settingsButton.connect('enter-event', () => {
    label.text = _('Tray overflow settings')
  })
  settingsButton.connect('leave-event', resetLabel)

  bar.add_child(label)
  bar.add_child(editButton)
  bar.add_child(settingsButton)

  return {
    bar,
    label,
    editButton,
    settingsButton,
    setText: (text) => {
      if (text) label.text = text
      else resetLabel()
    },
    resetText: resetLabel,
  }
}

const TrayOverflowButton = GObject.registerClass(
  {},
  class TrayOverflowButton extends PanelMenu.Button {
    _init(trayOverflow) {
      super._init(0.5, _('Hidden tray icons'))

      this._trayOverflow = trayOverflow
      this.add_style_class_name('tray-overflow-button')

      this._arrowIcon = new St.Icon({
        style_class: 'system-status-icon tray-overflow-arrow-icon',
        pivot_point: new Graphene.Point({ x: 0.5, y: 0.5 }),
      })

      let box = new St.BoxLayout({
        style_class: 'panel-status-indicators-box',
      })
      box.add_child(this._arrowIcon)
      this.add_child(box)

      this.updateArrowDirection(trayOverflow._panel.geom.position)
      this._buildMenu()
    }

    _buildMenu() {
      this.menu.actor.add_style_class_name('tray-overflow-menu')

      let gridSection = new PopupMenu.PopupMenuSection()
      this.gridBox = Utils.createBoxLayout({
        style_class: 'tray-overflow-grid',
        vertical: true,
      })
      gridSection.box.add_child(this.gridBox)
      this.menu.addMenuItem(gridSection)

      this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem())

      let footerSection = new PopupMenu.PopupMenuSection()
      this.controls = createTrayControlsBar(
        this._trayOverflow,
        'tray-overflow-footer',
      )
      footerSection.box.add_child(this.controls.bar)
      this.menu.addMenuItem(footerSection)
    }

    updateArrowDirection(position) {
      this._arrowIcon.icon_name =
        ARROW_ICONS[position] || ARROW_ICONS[St.Side.BOTTOM]
    }

    setOpenArrow(open) {
      this._arrowIcon.ease({
        rotation_angle_z: open ? 180 : 0,
        duration: 150,
        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
      })
    }
  },
)

/**
 * Manages collapsible overflow for tray/status icons in a Panel's _rightBox,
 * supporting either embedding into Quick Settings or a panel chevron button.
 */
export const TrayOverflow = class {
  constructor(panel) {
    this._panel = panel
    this._rightBox = panel._rightBox
    this._quickSettings = panel.statusArea[Utils.getSystemMenuInfo().name]
    this._items = new Map()
    this._signalsHandler = new Utils.GlobalSignalsHandler()
    this._editMode = false
    this._syncPendingId = 0
    this._knownIconsTimerId = 0
    this._closeOverflowTimerId = 0
    this._movingActor = null
    this._destroyed = false

    this._subMenuManager = new PopupMenu.PopupMenuManager(this._panel)
    // Prevent hover-switching between hidden tray icons inside the overflow container
    this._subMenuManager._changeMenu = () => {}
    this._subMenuManager._clickGesture.connect('recognize', () => {
      const event = this._subMenuManager._clickGesture.get_point_event(0)
      const targetActor = event ? global.stage.get_event_actor(event) : null
      const { menu: parentMenu, actor: parentBtn } =
        this._getActiveContainerMenu()

      if (
        targetActor &&
        parentMenu?.isOpen &&
        !parentMenu.actor.contains(targetActor) &&
        !parentBtn?.contains(targetActor)
      ) {
        parentMenu.close()
      }
    })

    this._overflowButton = new TrayOverflowButton(this)
    this._overflowButton.container._dtpTrayOverflowButton = true
    this._overflowButton.container.visible = false

    this._rightBox.insert_child_at_index(this._overflowButton.container, 0)
    this._panel.menuManager.addMenu(this._overflowButton.menu)
    this._panel.panelManager._adjustPanelMenuButton(
      this._overflowButton,
      this._panel.monitor,
      this._panel.geom.position,
    )

    this._initQuickSettingsSection()

    this._signalsHandler.add(
      [
        this._overflowButton.menu,
        'open-state-changed',
        (_menu, isOpen) => this._onOverflowMenuOpenStateChanged(isOpen),
      ],
      [this._rightBox, 'child-added', () => this._scheduleSync()],
      [
        this._rightBox,
        'child-removed',
        (_box, child) => this._onRightBoxChildRemoved(child),
      ],
      [this._rightBox, 'destroy', () => this.destroy()],
      [
        this._overflowButton,
        'destroy',
        () => {
          this._overflowButton = null
          this.destroy()
        },
      ],
      [
        SETTINGS,
        [
          'changed::tray-overflow-enabled',
          'changed::tray-overflow-location',
          'changed::tray-overflow-hide-by-default',
          'changed::tray-overflow-hidden-icons',
          'changed::tray-overflow-pinned-icons',
          'changed::tray-overflow-columns',
        ],
        () => this._scheduleSync(),
      ],
    )

    if (this._quickSettings?.menu) {
      this._signalsHandler.add(
        [
          this._quickSettings.menu,
          'open-state-changed',
          (_menu, isOpen) => this._onQuickSettingsOpenStateChanged(isOpen),
        ],
        [
          this._quickSettings,
          'notify::visible',
          () => this._scheduleSync(),
        ],
      )
    }

    this._scheduleSync()
  }

  _initQuickSettingsSection() {
    if (!this._quickSettings?.menu?.box) return

    this._qsSection = Utils.createBoxLayout({
      style_class: 'tray-overflow-qs-section',
      vertical: true,
      visible: false,
    })

    this._qsControls = createTrayControlsBar(this, 'tray-overflow-qs-header')
    this._qsGridBox = Utils.createBoxLayout({
      style_class: 'tray-overflow-grid',
      vertical: true,
    })

    this._qsSection.add_child(this._qsControls.bar)
    this._qsSection.add_child(this._qsGridBox)
    this._quickSettings.menu.box.add_child(this._qsSection)
  }

  _isQuickSettingsMode() {
    return (
      SETTINGS.get_string('tray-overflow-location') === 'QUICK_SETTINGS' &&
      Boolean(this._qsSection) &&
      Boolean(this._quickSettings?.visible)
    )
  }

  _getActiveContainerMenu() {
    if (this._isQuickSettingsMode()) {
      return {
        menu: this._quickSettings?.menu,
        actor: this._quickSettings,
      }
    }
    return {
      menu: this._overflowButton?.menu,
      actor: this._overflowButton,
    }
  }

  _getActiveControls() {
    return this._isQuickSettingsMode()
      ? this._qsControls
      : this._overflowButton?.controls
  }

  updatePosition() {
    if (!this._overflowButton) return

    let position = this._panel.geom.position
    this._overflowButton.updateArrowDirection(position)
    this._overflowButton.menu._boxPointer._userArrowSide = position
  }

  containsGrabActor(actor) {
    if (!actor) return false

    return (
      Boolean(this._overflowButton?.menu.actor.contains(actor)) ||
      Boolean(this._quickSettings?.menu?.actor.contains(actor)) ||
      Boolean(this._subMenuManager.activeMenu?.actor.contains(actor))
    )
  }

  setEditMode(enabled) {
    enabled = Boolean(enabled)
    if (this._editMode === enabled) return

    this._editMode = enabled
    if (this._overflowButton?.controls.editButton.checked !== enabled) {
      this._overflowButton.controls.editButton.checked = enabled
    }
    if (this._qsControls && this._qsControls.editButton.checked !== enabled) {
      this._qsControls.editButton.checked = enabled
    }

    this._overflowButton?.controls.resetText()
    this._qsControls?.resetText()
    this._sync()
  }

  openSettings() {
    if (this._quickSettings?.menu?.isOpen) {
      this._quickSettings.menu.close({ animate: false })
    }
    if (this._overflowButton?.menu?.isOpen) {
      this._overflowButton.menu.close({ animate: false })
    }

    SETTINGS.set_string('target-prefs-page', 'position:rightBox')
    DTP_EXTENSION.openPreferences()
  }

  destroy() {
    if (this._destroyed) return
    this._destroyed = true

    if (this._syncPendingId) {
      GLib.source_remove(this._syncPendingId)
      this._syncPendingId = 0
    }

    if (this._knownIconsTimerId) {
      GLib.source_remove(this._knownIconsTimerId)
      this._knownIconsTimerId = 0
    }

    if (this._closeOverflowTimerId) {
      GLib.source_remove(this._closeOverflowTimerId)
      this._closeOverflowTimerId = 0
    }

    this._signalsHandler.destroy()

    if (this._subMenuManager.activeMenu) {
      this._subMenuManager.activeMenu.close({ animate: false })
    }

    if (this._overflowButton?.menu?.isOpen) {
      this._overflowButton.menu.close({ animate: false })
    }

    for (let item of [...this._items.values()]) {
      if (item.inOverflow) {
        try {
          this._moveToRightBox(item, true)
        } catch {
          // Ignore actors already disposed during shell shutdown
        }
      }
      this._untrackItem(item)
    }
    this._items.clear()

    if (this._qsSection) {
      try {
        let qsParent = this._qsSection.get_parent()
        if (qsParent) qsParent.remove_child(this._qsSection)
        this._qsSection.destroy()
      } catch {
        // Ignore already-disposed actors during shell shutdown
      }
      this._qsSection = null
      this._qsGridBox = null
      this._qsControls = null
    }

    if (this._overflowButton) {
      this._panel.menuManager.removeMenu(this._overflowButton.menu)

      if (this._overflowButton.container?.get_parent() === this._rightBox) {
        this._rightBox.remove_child(this._overflowButton.container)
      }
      this._overflowButton.destroy()
      this._overflowButton = null
    }
  }

  _onOverflowMenuOpenStateChanged(isOpen) {
    this._overflowButton.setOpenArrow(isOpen)
    Main.messageTray.bannerBlocked = isOpen

    if (isOpen) {
      this._overflowButton.controls.resetText()
      return
    }

    if (this._subMenuManager.activeMenu) {
      this._subMenuManager.activeMenu.close({ animate: false })
    }

    if (this._editMode) {
      this.setEditMode(false)
    }
  }

  _onQuickSettingsOpenStateChanged(isOpen) {
    if (isOpen) {
      this._qsControls?.resetText()
      if (this._isQuickSettingsMode()) {
        for (let item of this._items.values()) {
          if (item.inOverflow) this._syncSubMenuAnchor(item)
        }
      }
      return
    }

    if (this._isQuickSettingsMode()) {
      if (this._subMenuManager.activeMenu) {
        this._subMenuManager.activeMenu.close({ animate: false })
      }
      if (this._editMode) {
        this.setEditMode(false)
      }
    }
  }

  _onRightBoxChildRemoved(child) {
    if (this._movingActor === child) return

    let item = this._items.get(child)
    if (item && !item.inOverflow) {
      this._untrackItem(item)
      this._items.delete(child)
      this._scheduleSync()
    }
  }

  _scheduleSync() {
    if (this._destroyed || this._syncPendingId) return

    this._syncPendingId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
      this._syncPendingId = 0
      if (!this._destroyed) {
        this._sync()
      }
      return GLib.SOURCE_REMOVE
    })
  }

  _sync() {
    if (this._destroyed || !this._rightBox || !this._overflowButton) return

    for (let child of this._rightBox.get_children()) {
      if (child._dtpTrayOverflowButton) continue

      if (!this._items.has(child)) {
        this._trackItem(child)
      }
    }

    let enabled = SETTINGS.get_boolean('tray-overflow-enabled')
    let useQuickSettings = this._isQuickSettingsMode()
    let knownChanged = false

    for (let item of this._items.values()) {
      if (this._refreshItemMetadata(item) && item.isVisible()) {
        knownChanged = true
      }

      if (item.isVisible() && !item.isSystemExcluded && !item.recordedKnown) {
        item.recordedKnown = true
        knownChanged = true
      }

      let inOverflow =
        enabled &&
        !item.isSystemExcluded &&
        (this._isIconHidden(item.id) || (this._editMode && item.isVisible()))

      if (inOverflow && !item.inOverflow) {
        this._moveToOverflow(item)
      } else if (!inOverflow && item.inOverflow) {
        this._moveToRightBox(item)
      }
    }

    if (knownChanged) {
      this._scheduleKnownIconsSave()
    }

    let visibleOverflowCount = this._rebuildGrid(useQuickSettings)

    if (
      this._overflowButton.container.get_parent() === this._rightBox &&
      this._rightBox.get_child_at_index(0) !== this._overflowButton.container
    ) {
      this._rightBox.set_child_at_index(this._overflowButton.container, 0)
    }

    let hasOverflowContent = enabled && (visibleOverflowCount > 0 || this._editMode)
    let showPanelButton = hasOverflowContent && !useQuickSettings
    let showQsSection = hasOverflowContent && useQuickSettings

    this._overflowButton.container.visible = showPanelButton
    if (this._qsSection) {
      this._qsSection.visible = showQsSection
    }

    if (!showPanelButton && this._overflowButton.menu.isOpen) {
      this._overflowButton.menu.close({ animate: false })
    }
  }

  _trackItem(container) {
    let button = this._getButtonForContainer(container)
    let role = this._findRoleForItem(container, button)

    let item = {
      container,
      button,
      role,
      id: '',
      name: '',
      iconName: '',
      isSystemExcluded: EXCLUDED_ROLES.has(role),
      inOverflow: false,
      cell: null,
      recordedKnown: false,
      signals: [],
      menuSignals: [],
      isVisible: () =>
        Boolean(
          container.visible && (!button || button === container || button.visible),
        ),
    }

    this._refreshItemMetadata(item)

    const connectItemSignal = (obj, sig, fn) => {
      if (obj && typeof obj.connect === 'function') {
        item.signals.push([obj, obj.connect(sig, fn)])
      }
    }

    connectItemSignal(container, 'notify::visible', () => this._scheduleSync())
    connectItemSignal(container, 'destroy', () => {
      this._onItemDestroyed(item)
    })

    if (button && button !== container) {
      connectItemSignal(button, 'notify::visible', () => this._scheduleSync())
      connectItemSignal(button, 'notify::accessible-name', () =>
        this._scheduleSync(),
      )
      connectItemSignal(button, 'menu-set', () => {
        if (item.inOverflow) {
          GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (!this._destroyed && item.inOverflow) {
              this._attachSubMenu(item)
            }
            return GLib.SOURCE_REMOVE
          })
        }
      })
    }

    this._items.set(container, item)
  }

  _untrackItem(item) {
    for (let [obj, id] of item.signals) {
      try {
        obj.disconnect(id)
      } catch {
        // Ignore already-disposed actors during teardown
      }
    }
    item.signals = []
    this._disconnectMenuSignals(item)
  }

  _onItemDestroyed(item) {
    if (item.cell) {
      if (item.cell.get_parent()) {
        item.cell.get_parent().remove_child(item.cell)
      }
      item.cell.destroy()
      item.cell = null
    }
    this._disconnectMenuSignals(item)
    item.signals = []
    this._items.delete(item.container)
    this._scheduleSync()
  }

  _getButtonForContainer(container) {
    return (
      (container instanceof St.Bin ? container.get_first_child() : null) ||
      container
    )
  }

  _findRoleForItem(container, button) {
    for (let [role, indicator] of Object.entries(this._panel.statusArea)) {
      if (!indicator) continue
      if (
        indicator === container ||
        indicator === button ||
        indicator.container === container
      ) {
        return role
      }
    }
    return null
  }

  _refreshItemMetadata(item) {
    let { container, button } = item
    let role = item.role || this._findRoleForItem(container, button)
    item.role = role
    item.isSystemExcluded = EXCLUDED_ROLES.has(role)

    let id = this._deriveItemId(button, role)
    let name = this._deriveItemName(button, role, id)
    let iconName = this._findIconName(button)

    let changed = id !== item.id || name !== item.name || iconName !== item.iconName
    item.id = id
    item.name = name
    item.iconName = iconName
    return changed
  }

  _deriveItemId(button, role) {
    if (button?._indicator) {
      let ind = button._indicator
      let rawId = ind.id || ind.title || role || ''
      rawId = rawId.replace(/[-_]\d+$/, '')

      if (/^chrome_app_indicator/i.test(rawId) && ind.title) {
        return `appindicator:${ind.title}`
      }
      if (rawId) return `appindicator:${rawId}`
    }

    if (
      typeof button?.uniqueId === 'string' &&
      button.uniqueId.startsWith('legacy:')
    ) {
      let parts = button.uniqueId.split(':')
      if (parts.length >= 2 && parts[1]) return `legacy:${parts[1]}`
    }

    if (role) return `role:${role}`

    return `actor:${button?.accessible_name || button?.constructor?.name || 'unknown'}`
  }

  _deriveItemName(button, role, id) {
    let ind = button?._indicator
    return (
      ind?.title ||
      ind?.accessibleName ||
      button?.accessible_name ||
      button?.get_accessible_name?.() ||
      role ||
      id
    )
  }

  _findIconName(actor) {
    if (!actor) return ''
    if (actor instanceof St.Icon && actor.icon_name) {
      return actor.icon_name
    }
    if (actor.get_children) {
      for (let child of actor.get_children()) {
        let name = this._findIconName(child)
        if (name) return name
      }
    }
    return ''
  }

  _isIconHidden(id) {
    if (SETTINGS.get_boolean('tray-overflow-hide-by-default')) {
      return !SETTINGS.get_strv('tray-overflow-pinned-icons').includes(id)
    }

    return SETTINGS.get_strv('tray-overflow-hidden-icons').includes(id)
  }

  _toggleIconHidden(id) {
    if (SETTINGS.get_boolean('tray-overflow-hide-by-default')) {
      let pinned = SETTINGS.get_strv('tray-overflow-pinned-icons')
      let idx = pinned.indexOf(id)
      if (idx >= 0) pinned.splice(idx, 1)
      else pinned.push(id)
      SETTINGS.set_strv('tray-overflow-pinned-icons', pinned)
    } else {
      let hidden = SETTINGS.get_strv('tray-overflow-hidden-icons')
      let idx = hidden.indexOf(id)
      if (idx >= 0) hidden.splice(idx, 1)
      else hidden.push(id)
      SETTINGS.set_strv('tray-overflow-hidden-icons', hidden)
    }
  }

  _moveToOverflow(item) {
    let { container, button } = item
    if (button?.menu?.isOpen) {
      button.menu.close({ animate: false })
    }

    let parent = container.get_parent()

    if (parent === this._rightBox) {
      this._movingActor = container
      this._rightBox.remove_child(container)
      this._movingActor = null
    } else if (parent) {
      parent.remove_child(container)
    }

    // Clear vertical panel width/style constraints while inside the overflow grid
    if (button && button !== container) {
      button.set_width?.(-1)
      button.remove_style_class_name?.('vertical')
    }

    // Strip panel-specific inline style overrides so overflow grid uses clean uniform styling
    if (this._panel.panelStyle?._rightBoxOperations?.length) {
      this._panel.panelStyle._recursiveApply(
        container,
        this._panel.panelStyle._rightBoxOperations,
        true,
      )
    }

    item.cell = this._createOverflowCell(item)
    item.inOverflow = true
    this._attachSubMenu(item)
  }

  _moveToRightBox(item, restoring = false) {
    let { container, button, cell } = item

    if (button?.menu?.isOpen) {
      button.menu.close({ animate: false })
    }

    this._detachSubMenu(item)

    if (cell) {
      if (cell.get_child() === container) {
        cell.child = null
      }
      if (cell.get_parent()) {
        cell.get_parent().remove_child(cell)
      }
      cell.destroy()
      item.cell = null
    }

    item.inOverflow = false

    if (container.get_parent() !== this._rightBox) {
      this._rightBox.add_child(container)
    }

    if (!restoring && this._panel.geom.vertical) {
      this._panel._onBoxActorAdded(this._rightBox)
    }
  }

  _createOverflowCell(item) {
    let cell = new St.Bin({
      style_class: 'tray-overflow-item',
      reactive: true,
      track_hover: true,
      x_align: Clutter.ActorAlign.CENTER,
      y_align: Clutter.ActorAlign.CENTER,
      child: item.container,
    })

    cell.connect('enter-event', () => {
      this._getActiveControls()?.setText(item.name)
    })
    cell.connect('leave-event', () => {
      this._getActiveControls()?.resetText()
    })
    cell.connect('captured-event', (_actor, event) => {
      if (!this._editMode) return Clutter.EVENT_PROPAGATE

      let type = event.type()
      if (
        type === Clutter.EventType.BUTTON_PRESS ||
        type === Clutter.EventType.TOUCH_BEGIN
      ) {
        this._toggleIconHidden(item.id)
        return Clutter.EVENT_STOP
      }
      if (
        type === Clutter.EventType.BUTTON_RELEASE ||
        type === Clutter.EventType.TOUCH_END
      ) {
        return Clutter.EVENT_STOP
      }

      return Clutter.EVENT_PROPAGATE
    })

    return cell
  }

  _syncSubMenuAnchor(item) {
    let { button } = item
    if (!button?.menu?._boxPointer) return

    if (this._isQuickSettingsMode() && this._qsSection) {
      let [qsX] = this._quickSettings.get_transformed_position()
      let [qsW] = this._quickSettings.get_transformed_size()
      let mon = this._panel.monitor
      let openLeft = qsX + qsW * 0.5 > mon.x + mon.width * 0.5

      let arrowSide = openLeft ? St.Side.RIGHT : St.Side.LEFT
      button.menu.sourceActor = this._qsSection
      button.menu._boxPointer.sourceActor = this._qsSection
      if (button.menu._boxPointer.updateArrowSide) {
        button.menu._boxPointer.updateArrowSide(arrowSide)
      } else {
        button.menu._boxPointer._userArrowSide = arrowSide
      }
    } else {
      button.menu.sourceActor = button
      button.menu._boxPointer.sourceActor = button
      if (button.menu._boxPointer.updateArrowSide) {
        button.menu._boxPointer.updateArrowSide(this._panel.geom.position)
      } else {
        button.menu._boxPointer._userArrowSide = this._panel.geom.position
      }
    }
  }

  _attachSubMenu(item) {
    let { button } = item
    if (!button?.menu) return

    this._disconnectMenuSignals(item)
    this._panel.menuManager.removeMenu(button.menu)
    this._subMenuManager.addMenu(button.menu)
    this._syncSubMenuAnchor(item)

    let id = button.menu.connect('open-state-changed', (_menu, isOpen) => {
      if (isOpen) {
        this._syncSubMenuAnchor(item)
        return
      }

      // If a menu item inside the tray icon's menu was clicked and closed the menu,
      // dismiss the parent overflow container on idle as well.
      let event = Clutter.get_current_event()
      let target = event ? global.stage.get_event_actor(event) : null
      let { menu: parentMenu } = this._getActiveContainerMenu()
      if (
        target &&
        button.menu.actor.contains(target) &&
        event.type() !== Clutter.EventType.KEY_PRESS &&
        parentMenu?.isOpen
      ) {
        if (this._closeOverflowTimerId) {
          GLib.source_remove(this._closeOverflowTimerId)
        }
        this._closeOverflowTimerId = GLib.idle_add(
          GLib.PRIORITY_DEFAULT_IDLE,
          () => {
            this._closeOverflowTimerId = 0
            let { menu: activeParent } = this._getActiveContainerMenu()
            if (!this._destroyed && activeParent?.isOpen) {
              activeParent.close()
            }
            return GLib.SOURCE_REMOVE
          },
        )
      }
    })
    item.menuSignals.push([button.menu, id])
  }

  _detachSubMenu(item) {
    let { button } = item
    this._disconnectMenuSignals(item)

    if (!button?.menu) return

    button.menu.sourceActor = button
    if (button.menu._boxPointer) {
      button.menu._boxPointer.sourceActor = button
      if (button.menu._boxPointer.updateArrowSide) {
        button.menu._boxPointer.updateArrowSide(this._panel.geom.position)
      } else {
        button.menu._boxPointer._userArrowSide = this._panel.geom.position
      }
    }

    this._subMenuManager.removeMenu(button.menu)
    this._panel.menuManager.addMenu(button.menu)
  }

  _disconnectMenuSignals(item) {
    for (let [obj, id] of item.menuSignals) {
      try {
        obj.disconnect(id)
      } catch {
        // Ignore already-disposed menus
      }
    }
    item.menuSignals = []
  }

  _clearGrid(gridBox) {
    if (!gridBox) return

    for (let row of gridBox.get_children()) {
      for (let cell of row.get_children()) {
        row.remove_child(cell)
      }
      gridBox.remove_child(row)
      row.destroy()
    }
  }

  _rebuildGrid(useQuickSettings) {
    this._clearGrid(this._overflowButton.gridBox)
    this._clearGrid(this._qsGridBox)

    let targetGrid = useQuickSettings
      ? this._qsGridBox
      : this._overflowButton.gridBox
    let columns = Math.max(1, SETTINGS.get_int('tray-overflow-columns'))
    let visibleCount = 0
    let currentRow = null
    let col = 0

    for (let item of this._items.values()) {
      if (!item.inOverflow || !item.cell) continue

      let isVisible = item.isVisible()
      item.cell.visible = isVisible
      item.cell.x_expand = useQuickSettings

      if (useQuickSettings) {
        item.cell.add_style_class_name('tray-overflow-qs-item')
      } else {
        item.cell.remove_style_class_name('tray-overflow-qs-item')
      }

      item.cell.remove_style_class_name('tray-overflow-item-pinned')
      item.cell.remove_style_class_name('tray-overflow-item-hidden')

      if (this._editMode) {
        let hidden = this._isIconHidden(item.id)
        item.cell.add_style_class_name(
          hidden ? 'tray-overflow-item-hidden' : 'tray-overflow-item-pinned',
        )
      }

      if (!isVisible) continue

      if (!currentRow || col >= columns) {
        currentRow = new St.BoxLayout({ style_class: 'tray-overflow-row' })
        targetGrid.add_child(currentRow)
        col = 0
      }

      currentRow.add_child(item.cell)
      col++
      visibleCount++
    }

    return visibleCount
  }

  _scheduleKnownIconsSave() {
    if (this._destroyed) return

    if (this._knownIconsTimerId) {
      GLib.source_remove(this._knownIconsTimerId)
    }

    this._knownIconsTimerId = GLib.timeout_add(
      GLib.PRIORITY_DEFAULT,
      300,
      () => {
        this._knownIconsTimerId = 0
        if (!this._destroyed) {
          this._saveKnownIcons()
        }
        return GLib.SOURCE_REMOVE
      },
    )
  }

  _saveKnownIcons() {
    let known = {}
    try {
      known = JSON.parse(SETTINGS.get_string('tray-overflow-known-icons')) || {}
    } catch {
      known = {}
    }

    let changed = false
    for (let item of this._items.values()) {
      if (item.isSystemExcluded || !item.isVisible() || !item.id) continue

      let prev = known[item.id]
      let next = {
        name: item.name || item.id,
        iconName: item.iconName || prev?.iconName || '',
      }

      if (
        !prev ||
        prev.name !== next.name ||
        prev.iconName !== next.iconName
      ) {
        known[item.id] = next
        changed = true
      }
    }

    if (changed) {
      SETTINGS.set_string('tray-overflow-known-icons', JSON.stringify(known))
    }
  }
}
