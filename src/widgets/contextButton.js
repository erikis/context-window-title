import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import { AppMenu } from 'resource:///org/gnome/shell/ui/appMenu.js';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { WindowMenu } from 'resource:///org/gnome/shell/ui/windowMenu.js';

import * as Values from '../preferences/values.js';

const GNOME_MAJOR = parseInt(Config.PACKAGE_VERSION);
const GNOME_POST_49 = GNOME_MAJOR >= 49;
const GNOME_POST_50 = GNOME_MAJOR >= 50;
const GNOME_POST_51 = GNOME_MAJOR >= 51;
const CLICK_GESTURE = GNOME_POST_49; // Also enables use of LongPressGesture
const BASE_PADDING = 6; // $base_padding from gnome-shell's _common.scss (in px)

export default class ContextButton extends PanelMenu.Button {
    static {
        GObject.registerClass(this);
    }

    constructor() {
        super(0, null, true); // true for dontCreateMenu

        this._isContextButton = false;
        this._isWindowButton = false;
        this._isTitleButton = false;
        this._isUpdating = false;
        this._isDirty = false;
        this._isHover = false;
        this._isActuallyApps = false;
        this._isTempFixedTitleWidth = false;
        this._focusWindow = null;
        this._focusApp = null;
        this._updateTitleTimeout = null;
        this._longPressTimeout = null;
        this._longPressHandled = false;

        // X11 compatbility mode
        this._isX11 = GLib.getenv('XDG_SESSION_TYPE') === 'x11';

        // Prevent squeezing of the padding when the title is too long
        // In gnome-shell's data/theme/gnome-shell-sass/widgets/_panel.scss:
        // -natural-hpadding: $base_padding * 2;
        // -minimum-hpadding: $base_padding;
        // Reduce the 'natural' padding to the 'minimum', which can be compensated
        // by adding a default of $base_padding internal padding left and right
        this.style = `-minimum-hpadding: ${BASE_PADDING}px; -natural-hpadding: ${BASE_PADDING}px`;

        // When focused, handle space key press as a primary button click
        if (GNOME_POST_50) {
            const keyController = new Clutter.KeyController(); // GNOME 50+ only
            keyController.connectObject(
                'key-press',
                () => {
                    // Don't handle key presses with modifier keys
                    const [, symbol] = keyController.get_key();
                    const [, pressed, latched] = keyController.get_state();
                    if (pressed || latched) {
                        return Clutter.EVENT_PROPAGATE;
                    }

                    // Handle space, but reserve Enter for opening the menu
                    if (this._isContextButton && symbol === Clutter.KEY_space) {
                        return this._onClickContextOverview();
                    }
                    return Clutter.EVENT_PROPAGATE;
                },
                this
            );
            this.add_action(keyController);
        }

        this._appMenu = new AppMenu(this);
        Main.panel.menuManager.addMenu(this._appMenu);
        this._windowMenu = null; // To be set by _patchAppMenu()
        this._isWindowMenu = true; // Flag to enable embedded window menu
        this._isAppMenuPatched = false; // Call _setAppMenuPatched() to change
        this._updateMenu = null; // To be set by _setAppMenuPatched()
        this.setMenu(this._appMenu);

        this._box = new St.BoxLayout({
            style: `padding-left: ${BASE_PADDING}px; padding-right: ${BASE_PADDING}px`,
        });
        this._fallbackIcon = new Gio.ThemedIcon({
            name: 'application-x-sharedlib-symbolic',
        });
        this._icon = new St.Icon({ fallback_gicon: this._fallbackIcon });
        this._icon.hide(); // Hide initially to not show fallback icon briefly
        this._box.add_child(this._icon);
        this._padding = new St.Label();
        this._box.add_child(this._padding);
        this._title = new St.Label({ y_align: Clutter.ActorAlign.CENTER });
        this._box.add_child(this._title);
        this.add_child(this._box);

        // GNOME 49+ has Clutter.ClickGesture and LongPressGesture
        if (this._clickGesture) {
            // Set and added by PanelMenu.Button
            this.remove_action(this._clickGesture);
        }
        if (CLICK_GESTURE) {
            this._clickGesture = new Clutter.ClickGesture();
            this._clickGesture.connectObject(
                'recognize',
                (gesture) => {
                    this._onClick(gesture, true);
                },
                this
            );
            this.add_action(this._clickGesture);
            this._longPressGesture = new Clutter.LongPressGesture();
            this._longPressGesture.connectObject(
                'may-recognize',
                (gesture) =>
                    this._focusWindow &&
                    gesture.get_button() === Clutter.BUTTON_PRIMARY,
                this
            );
            this._longPressGesture.connectObject(
                'recognize',
                () => {
                    this._onLongPress();
                },
                this
            );
            this.add_action(this._longPressGesture);
        }

        this._appMenu.connectObject(
            'open-state-changed',
            (menu, isOpen) => {
                if (isOpen) {
                    if (this._updateMenu) {
                        this._updateMenu();
                    }
                } else {
                    if (this._isX11) {
                        // For X11, run postponed update on menu close
                        this.#update();
                    }
                }
            },
            this
        );
    }

    destroy() {
        // Remove any timeouts that might be running
        if (this._updateTitleTimeout !== null) {
            GLib.source_remove(this._updateTitleTimeout);
            this._updateTitleTimeout = null;
        }
        if (this._longPressTimeout !== null) {
            GLib.source_remove(this._longPressTimeout);
            this._longPressTimeout = null;
        }

        // Signals connected using connectObject() will be automatically disconnected when
        // the object (this) is destroyed. See gnome-shell's js/misc/signalTracker.js.
        // No signals are connected using connect() requiring manual disconnect on destroy.
        this._clickGesture = null;
        this._longPressGesture = null;
        this._windowMenu = null; // Submenu of the app menu
        if (this._appMenu) {
            Main.panel.menuManager.removeMenu(this._appMenu);
        }
        this._appMenu = null;
        this._connectedDisplay = null;
        this._connectedTracker = null;
        this._connectedShowAppsButton = null;
        this._connectedOverview = null;
        this._connectedWindow = null;
        this._focusWindow = null;
        this._focusApp = null;

        super.destroy();
    }

    _setAppMenuPatched(enabled) {
        if (this._isAppMenuPatched === enabled) {
            return;
        }
        this._isAppMenuPatched = enabled;
        if (this._isAppMenuPatched) {
            this._updateMenu = this._patchAppMenu(this._appMenu);
            // this._updateMenu being set to a function means patch was successful
        } else if (this._updateMenu) {
            this._updateMenu = null;
            this._unpatchAppMenu(this._appMenu);
        }
    }

    _patchAppMenu(appMenu) {
        // Compatibility checks
        if (
            !(
                typeof appMenu._updateWindowsSection === 'function' &&
                appMenu._windowSection instanceof PopupMenu.PopupMenuSection &&
                appMenu._openWindowsHeader instanceof
                    PopupMenu.PopupSeparatorMenuItem
            ) ||
            appMenu._openWindowsMenuItem ||
            appMenu._originalWindowSection ||
            appMenu._windowMenuItem ||
            appMenu._overriddenMethods
        ) {
            return null; // Unsupported or already patched - stop here
        }

        // Convert "Open Windows" from a section to a submenu
        const openWindowsMenuItem = new PopupMenu.PopupSubMenuMenuItem(
            appMenu._openWindowsHeader.label.text,
            false
        );
        appMenu.addMenuItem(openWindowsMenuItem, 0);
        appMenu._openWindowsMenuItem = openWindowsMenuItem;
        const openWindowsMenu = openWindowsMenuItem.menu;
        appMenu._originalWindowSection = appMenu._windowSection;
        appMenu._windowSection = openWindowsMenu;
        appMenu._originalWindowSection.removeAll();

        // Adjust the animation of opening/closing the submenu (but keep arrow as-is)
        // The ease method comes from gnome-shell's js/ui/environment.js
        const overrideEaseMethod = (actor) => {
            if (!Object.prototype.hasOwnProperty.call(actor, 'ease')) {
                actor.ease = (props) =>
                    Clutter.Actor.prototype.ease.call(
                        actor,
                        this._adjustSubMenuEaseProps(actor, props)
                    );
            }
        };
        overrideEaseMethod(openWindowsMenu.actor);

        // When updating the app menu as it opens
        let windowMenuItem = null;
        const updateMenu = () => {
            // Open the "Open Windows" submenu initially
            if (
                openWindowsMenuItem.is_visible() &&
                this._menuOpenWindows !==
                    Values.ButtonMenuOpenWindows.ALWAYS_AND_CLOSED
            ) {
                openWindowsMenu.open(
                    GNOME_POST_51 ? { animate: false } : false
                );
            }

            // Populate the embedded window menu
            if (windowMenuItem) {
                const windowMenu = windowMenuItem.menu;
                windowMenu.removeAll();
                const windowMenuBuilder = Object.create(windowMenu);
                const windowMenuPrototype = WindowMenu.prototype;
                // WindowMenu overrides addAction() to set a default ornament of none.
                // Just Perfection's API.js replaces _buildMenu with a function
                // that accesses _oldBuildMenu where it has put the original function.
                Object.getOwnPropertyNames(windowMenuPrototype).forEach(
                    (key) => {
                        windowMenuBuilder[key] = windowMenuPrototype[key];
                    }
                );
                if (this._focusWindow) {
                    windowMenuBuilder._buildMenu(this._focusWindow);
                }
            }
        };

        // Replace the app menu's _updateWindowsSection() with a function
        // that calls the original function and applies changes to the menu
        const originalUpdateWindowsSection =
            appMenu._updateWindowsSection.bind(appMenu);
        appMenu._updateWindowsSection = () => {
            // Doing an extra remove all initially prevents the windows sometimes
            // being added twice on X11 (e.g., when switcing between two Files windows)
            openWindowsMenu.removeAll();

            // Original "Open Windows" section menu update
            originalUpdateWindowsSection();

            // Apply menu changes
            if (appMenu._openWindowsHeader.is_visible()) {
                openWindowsMenuItem.show();
            } else {
                openWindowsMenuItem.hide();
            }
            appMenu._openWindowsHeader.hide();
            this._windowMenu = null;
            windowMenuItem?.destroy();
            windowMenuItem = null;
            appMenu._windowMenuItem = null;
            if (this._isWindowMenu && appMenu._app) {
                windowMenuItem = new PopupMenu.PopupSubMenuMenuItem(
                    appMenu._app.get_name() || '',
                    false
                );
                appMenu._windowMenuItem = windowMenuItem;
                const windowMenu = windowMenuItem.menu;
                this._windowMenu = windowMenu; // So it can be emptied in #update()
                overrideEaseMethod(windowMenu.actor);
                appMenu.addMenuItem(windowMenuItem, 0);
            }
            if (appMenu.isOpen) {
                updateMenu();
            }
        };
        appMenu._updateWindowsSection();

        // If additonal overrides have been requested, do them now
        if (this._appMenuOverrides) {
            appMenu._overriddenMethods = [];
            for (const [methodName, override] of Object.entries(
                this._appMenuOverrides
            )) {
                if (
                    !Object.prototype.hasOwnProperty.call(appMenu, methodName)
                ) {
                    appMenu._overriddenMethods.push(methodName);
                    appMenu[methodName] = override;
                    appMenu[methodName](); // Assuming an update method that should be called
                }
            }
        }

        return updateMenu; // Call when menu is being opened
    }

    _adjustSubMenuEaseProps(actor, props) {
        if (this._menuAdjustSubMenu === Values.ButtonMenuAdjustSubMenu.OFF) {
            return props;
        }
        const newProps = { ...props };

        // Cut duration by half, matching mid-point of arrow rotation
        if (props.duration === 250) {
            newProps.duration = 125;
        }

        // Prevent appearance of overshooting
        if (props.height >= 0 && props.margin_bottom === undefined) {
            // .popup-sub-menu has margin-bottom: $base_padding, so that when the submenu
            // is open, there is some vertical space before the next menu item.
            // However, this seems to not be properly accounted for during easing.
            const themeNode = actor.get_theme_node();
            const marginBottom = themeNode.get_margin(St.Side.BOTTOM);
            if (props.height >= marginBottom) {
                newProps.height -= marginBottom;
            }

            // Animate the margin-bottom property
            const isOpening = props.height > 0;
            newProps.margin_bottom = isOpening ? marginBottom : 0;
            const origStyle = actor.style; // Probably null
            actor.style = `${origStyle ?? ''}; margin-bottom: ${isOpening ? 0 : marginBottom}px`;
            const onComplete = props.onComplete;
            newProps.onComplete = () => {
                actor.style = origStyle;
                onComplete?.();
            };
        }

        return newProps;
    }

    _unpatchAppMenu(appMenu) {
        // Patch checks
        if (!(appMenu._openWindowsMenuItem && appMenu._originalWindowSection)) {
            return;
        }

        appMenu._overriddenMethods?.forEach((methodName) => {
            delete appMenu[methodName];
            appMenu[methodName]?.call(appMenu); // Call original update method
        });
        delete appMenu._overriddenMethods;
        appMenu._windowMenuItem?.destroy();
        delete appMenu._windowMenuItem;
        appMenu._openWindowsMenuItem.destroy();
        delete appMenu._openWindowsMenuItem;
        appMenu._windowSection = appMenu._originalWindowSection;
        delete appMenu._originalWindowSection;
        delete appMenu._updateWindowsSection; // Revert to prototype's method
        appMenu._updateWindowsSection();
    }

    _update() {
        if (this._isWindowButton || this._isTitleButton) {
            if (!this._connectedDisplay) {
                this._connectedDisplay = global.display;
                this._connectedDisplay.connectObject(
                    'notify::focus-window',
                    () => {
                        if (this._titleType === Values.ButtonTitleType.WINDOW) {
                            // Run update for every new focused window
                            this.#update();
                            return;
                        }

                        const focusWindow =
                            this._isWindowButton || this._isTitleButton
                                ? global.display.get_focus_window()
                                : null;
                        const focusApp = focusWindow
                            ? Shell.WindowTracker.get_default().get_window_app(
                                  focusWindow
                              )
                            : null;
                        if (
                            focusApp !== this._focusApp &&
                            (this._titleType === Values.ButtonTitleType.APP ||
                                (this._titleType ===
                                    Values.ButtonTitleType.NO_TITLE &&
                                    this._iconChange <=
                                        Values.ButtonIconChange
                                            .APP_ICON_OR_STATIC))
                        ) {
                            // Run update for every new focused app
                            this.#update();
                            return;
                        }

                        // Keep focused window and app up-to-date without an update
                        this._focusWindow = focusWindow;
                        this._windowMenu?.removeAll();
                        this._appMenu?.setApp(focusApp);
                        this._focusApp = focusApp;
                    },
                    this
                );
            }
            if (!this._connectedTracker) {
                this._connectedTracker = Shell.WindowTracker.get_default();
                this._connectedTracker.connectObject(
                    'notify::focus-app',
                    () => {
                        const focusWindow = global.display.get_focus_window();
                        if (focusWindow && focusWindow === this._focusWindow) {
                            const focusApp =
                                Shell.WindowTracker.get_default().get_window_app(
                                    focusWindow
                                );
                            if (focusApp && focusApp !== this._focusApp) {
                                // Force update even if the focused window hasn't changed
                                // (e.g., LibreOffice launcher switching to Writer)
                                this.#disconnectWindow(); // Avoid immediate update of title
                                this.#update(true);
                            }
                        }
                    },
                    this
                );
            }
        } else if (!this._isWindowButton && !this._isTitleButton) {
            // Used for 'notify::focus-window'
            this._connectedDisplay?.disconnectObject(this);
            this._connectedDisplay = null;
            // Used for 'notify::focus-app'
            this._connectedTracker?.disconnectObject(this);
            this._connectedTracker = null;
        }
        this.#update(true, true, true);
    }

    #update(isInit = false, isQuickOut = false, isQuickIn = false) {
        if (this._isUpdating) {
            this._isDirty = true;
            return;
        } else {
            this._isDirty = false;
        }

        const focusWindow = global.display.get_focus_window();
        if (!isInit) {
            if (focusWindow === null && this._isX11 && this._appMenu?.isOpen) {
                // On X11, when opening panel menus, the window loses focus
                return;
            }
            if (focusWindow && focusWindow === this._focusWindow) {
                // When focus returns to same window (probably X11)
                return;
            }
        }

        // Used for 'notify::checked'
        this._connectedShowAppsButton?.disconnectObject(this);
        this._connectedShowAppsButton = null;
        // Used for 'hiding' and 'showing'
        this._connectedOverview?.disconnectObject(this);
        this._connectedOverview = null;
        // Only set _focusWindow to non-null if window/title functionality enabled
        this._focusWindow =
            this._isWindowButton || this._isTitleButton ? focusWindow : null;

        this._windowMenu?.removeAll();
        if (this.#updatePrepare(isInit)) {
            if (this.mapped) {
                this._isUpdating = true;
                this.#updateOldOut(isQuickOut, isQuickIn);
            } else {
                // Don't continue the update yet if the button is unmapped, probably
                // because the panel is hidden (e.g., by the Hide Top Bar extension)
                this._isDirty = true;
            }
        }
    }

    #updatePrepare(isInit) {
        if (isInit || this._isWindowButton || this._isTitleButton) {
            this._newIcon?.destroy();
            this._newIcon = new St.Icon({
                fallback_gicon: this._fallbackIcon,
                icon_size: this._iconSize,
                style: this._isSymbolic ? '-st-icon-style: symbolic' : null,
            });
            this._newIcon.hide();
            this._box.insert_child_at_index(this._newIcon, 0);
        } else {
            this._newIcon = null;
        }

        let focusApp = null;
        if (this._focusWindow !== null) {
            // _newIcon has been set because _isWindowButton || _isTitleButton
            focusApp = Shell.WindowTracker.get_default().get_window_app(
                this._focusWindow
            );
            if (
                this._iconChange <= Values.ButtonIconChange.APP_ICON_OR_STATIC
            ) {
                if (focusApp !== null) {
                    this._newIcon.set_gicon(focusApp.get_icon());
                }
            } else if (
                !this._isContextButton &&
                this._iconChange >= Values.ButtonIconChange.NO_APP_ICON
            ) {
                // Only possibility is to set a static icon (if it's the default
                // app grid icon, it won't make sense, but it can be configured)
                this._updateContextIcon();
            }
        }
        this._appMenu?.setApp(focusApp);
        this._focusApp = focusApp;

        return this._newIcon !== null;
    }

    #updateOldOut(isQuickOut, isQuickIn) {
        // Manually unset hover state, so that the button won't blink as update is finished
        // if the mouse pointer is then outside, due to a now smaller button. vfunc_enter and
        // vfunc_leave keep track of the pointer entering/leaving the button, so that hover state
        // can be restored if the mouse pointer is still within the button as update is finished.
        // Ideally sync_hover() would work, but in GNOME 49+ it seems to have an implementation
        // which not fully handles the pointer leaving while a mouse button is pressed.
        this.hover = false;

        // If ease time is going to be zero, and the button isn't going to be hidden,
        // skip ahead in order to avoid flicker (was noticeable when switching workspaces)
        if (isQuickOut || this._easeTime === 0) {
            if (this._focusWindow !== null || this._isContextButton) {
                this.#disconnectWindow();
                this.#updateDo(isQuickIn);
                return;
            }
        }

        // gnome-shell #8441 workaround:
        // When switching workspaces, the workspace indicator varies in size throughout its
        // animation, causing the context button to tremble. If the the title is too long
        // and therefore ellipsized, sometimes the character from which it is ellipsized
        // will not be consistent (depending on the string and exact available space).
        // As this is slightly distracting, temporarily use a fixed width for the title.
        // Note that this can't be limited to when Main.wm._switchInProgress is true
        // because it is false when switching workspaces in the overview.
        this.#tempFixTitleWidth();

        // The initial fade-out also gives time to finish pre-loading the new icon
        this.ease({
            opacity: 0,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            duration: isQuickOut ? 0 : this._easeTime,
            onStopped: (isFinished) => {
                this.#unsetTempFixTitleWidth();
                this.#disconnectWindow();
                if (isFinished) {
                    this.#updateDo(isQuickIn);
                } else {
                    this._isUpdating = false;
                    this._isDirty = true;
                }
            },
        });
    }

    #disconnectWindow() {
        // Used for 'notify::title'
        this._connectedWindow?.disconnectObject(this);
        this._connectedWindow = null;
    }

    #updateDo(isQuickIn) {
        if (this._newIcon) {
            this._icon.destroy();
            this._icon = this._newIcon;
            this._newIcon = null;
            if (this._iconSize > 0) {
                this._icon.show();
            }
        }
        if (this._isDirty) {
            this._isUpdating = false;
            this._focusWindow = null;
            // Start over instead of continuing with old state
            this.#update(false, true);
        } else {
            this._connectedWindow = this._focusWindow;
            this._updateTitle(); // Might use this._connectedWindow
            // If window/title functionality
            if (this._focusWindow !== null) {
                if (
                    this._isTitleButton &&
                    this._titleType === Values.ButtonTitleType.WINDOW
                ) {
                    this._connectedWindow.connectObject(
                        'notify::title',
                        () => this._updateTitle(),
                        GObject.ConnectFlags.AFTER,
                        this
                    );
                } else {
                    this._connectedWindow = null; // Connecting wasn't necessary
                }
            }
            // If context functionality (AND not window/title functionality unless a
            // context icon is going to be used instead of an app icon)
            if (
                this._isContextButton &&
                (this._focusWindow === null ||
                    this._iconChange >= Values.ButtonIconChange.NO_APP_ICON)
            ) {
                this._updateContextIcon();
                if (
                    this._iconChange !==
                        Values.ButtonIconChange.APP_ICON_OR_STATIC &&
                    this._iconChange !== Values.ButtonIconChange.STATIC
                ) {
                    this.#connectContext();
                }
            }
            // If no functionality is currently possible
            if (this._focusWindow === null && !this._isContextButton) {
                // Set zero width instead of calling hide() because easings were
                // skipped when in conjunction with workspace switch
                this.set({ can_focus: false, width: 0 });
                if (this._isHover) {
                    this.hover = true;
                }
                this._isUpdating = false;
                return;
            } else if (!this.can_focus) {
                this.set({
                    can_focus: true,
                    width: -1, // Restore after using zero width to hide (see above)
                    min_width: this._minimumWidth > 0 ? this._minimumWidth : 1,
                    min_width_set: this._minimumWidth > 0,
                });
            }
            if (this._isHover) {
                this.hover = true;
            }
            if (this.mapped) {
                this.#updateNewIn(isQuickIn);
            } else {
                this._isUpdating = false;
                this._isDirty = true;
            }
        }
    }

    #connectContext() {
        let handler = () => this._updateContextIcon();
        const showAppsButton = Main.overview.dash.showAppsButton;
        if (!this._connectedShowAppsButton) {
            this._connectedShowAppsButton = showAppsButton;
            this._connectedShowAppsButton.connectObject(
                'notify::checked',
                handler,
                GObject.ConnectFlags.AFTER,
                this
            );
            // Reconnected in #reconnectShowApps() if showAppsButton changes
        }
        if (!this._connectedOverview) {
            this._connectedOverview = Main.overview;
            this._connectedOverview.connectObject(
                'hiding',
                handler,
                GObject.ConnectFlags.AFTER,
                this
            );
            this._connectedOverview.connectObject(
                'showing',
                handler,
                GObject.ConnectFlags.AFTER,
                this
            );
        }
    }

    #updateNewIn(isQuickIn) {
        this.#tempFixTitleWidth();
        this.ease({
            opacity: 255,
            duration: isQuickIn ? 0 : this._easeTime,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: (isFinished) => {
                this.#unsetTempFixTitleWidth();
                this._isUpdating = false;
                if (isFinished) {
                    if (this._isDirty) {
                        // Start another update if the state has become stale
                        this.#update();
                    }
                } else {
                    this._isDirty = true;
                }
            },
        });
    }

    #tempFixTitleWidth() {
        if (this._isTempFixedTitleWidth) {
            return;
        }
        if (this._titleWidth < 0) {
            let titleWidth = this._title.get_width();
            let preferredWidth = this._title.get_preferred_width(
                this._title.get_height()
            )[1];
            if (preferredWidth > titleWidth) {
                this._title.set_width(titleWidth);
                this._isTempFixedTitleWidth = true;
                return;
            }
        }
        this._isTempFixedTitleWidth = false;
    }

    #unsetTempFixTitleWidth() {
        if (this._isTempFixedTitleWidth) {
            this._title.set_width(this._titleWidth);
            this._isTempFixedTitleWidth = false;
        }
    }

    _updateTitle() {
        let title;
        if (this._isTitleButton) {
            switch (this._titleType) {
                case Values.ButtonTitleType.WINDOW:
                    title = this._connectedWindow?.get_title();
                    break;
                case Values.ButtonTitleType.APP:
                    title = this._focusApp?.get_name();
                    break;
            }
        }
        if (typeof title === 'string' && title.length > 0) {
            if (!this._padding.visible) {
                this._padding.show();
            }
            this._title.set_text(title);
            this.accessible_name = title;
        } else {
            this._title.set_text('');

            // Hide the padding if the title width is dynamic
            if (this._titleWidth < 0) {
                this._padding.hide();
            }

            // Even though no title is visible, set the accessible name to the app name
            // as indication that there is an app menu
            this.accessible_name = this._focusApp?.get_name() || '';
        }

        // Give a moment for widths to be calculated
        const removeUpdateTitleTimeout = () => {
            if (this._updateTitleTimeout !== null) {
                GLib.source_remove(this._updateTitleTimeout);
                this._updateTitleTimeout = null;
            }
        };
        removeUpdateTitleTimeout();
        this._updateTitleTimeout = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            0,
            () => {
                removeUpdateTitleTimeout();
                // If this is during easing out/in, do special handling of ellipsized title
                if (this._isUpdating) {
                    this.#tempFixTitleWidth();
                }
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    _updateContextIcon() {
        if (
            this._focusWindow === null ||
            !(this._isTitleButton || this._isWindowButton) ||
            this._iconChange >= Values.ButtonIconChange.NO_APP_ICON
        ) {
            const icon = this._newIcon || this._icon;
            if (
                this._isContextButton &&
                Main.overview.visibleTarget &&
                this._iconChange !==
                    Values.ButtonIconChange.APP_ICON_OR_STATIC &&
                this._iconChange !== Values.ButtonIconChange.STATIC
            ) {
                this.#updateContextIconOverview(icon);
            } else {
                icon.set_icon_name(this._contextIcon);
            }
            this.#reconnectShowApps();
        }
    }

    #updateContextIconOverview(icon) {
        const showAppsButton = Main.overview.dash.showAppsButton;
        if (
            this._isWindowsToggle &&
            (showAppsButton.checked || this._isActuallyApps)
        ) {
            icon.set_icon_name('shell-focus-windows-symbolic');
        } else if (!this._isDesktopToggle && !showAppsButton.checked) {
            icon.set_icon_name('shell-focus-app-grid-symbolic');
        } else {
            icon.set_icon_name('shell-focus-desktop-symbolic');
        }
    }

    #reconnectShowApps() {
        // If another extension (e.g., Dash to Dock) has replaced the
        // showAppsButton, disconnect and reconnect to the new button
        const showAppsButton = Main.overview.dash.showAppsButton;
        if (
            this._connectedShowAppsButton &&
            showAppsButton !== this._connectedShowAppsButton
        ) {
            this._connectedShowAppsButton.disconnectObject(this);
            this._connectedShowAppsButton = showAppsButton;
            this._connectedShowAppsButton.connectObject(
                'notify::checked',
                () => this._updateContextIcon(),
                GObject.ConnectFlags.AFTER,
                this
            );
        }
    }

    _toggleMenu(isFocused = false) {
        const appMenu = this._appMenu;
        if (appMenu && this._focusApp) {
            appMenu.toggle();
            if (isFocused && appMenu.isOpen) {
                appMenu.actor.navigate_focus(
                    null,
                    St.DirectionType.TAB_FORWARD,
                    false
                );
            }
        }
    }

    _onPress(event) {
        const button =
            event.type() === Clutter.EventType.TOUCH_BEGIN
                ? Clutter.BUTTON_PRIMARY
                : event.get_button();

        // Context button functionality
        if (this._isContextButton) {
            let ret = this.#onPressContext(button);
            if (ret !== undefined) {
                return ret;
            }
            // Not context button usage, fall through
        }

        // Window/title button functionality
        return this.#onPressWindow(button);
    }

    #onPressContext(button) {
        switch (button) {
            case 8: // Back button
            case 9: // Forward button
                return Clutter.EVENT_PROPAGATE;
        }
        if (
            this._focusWindow === null ||
            button === Clutter.BUTTON_PRIMARY ||
            (!this._isTitleButton &&
                !(
                    this._isWindowButton &&
                    (button === Clutter.BUTTON_SECONDARY ||
                        button === Clutter.BUTTON_MIDDLE)
                )) ||
            (this._isTitleButton &&
                !this._isWindowButton &&
                button === Clutter.BUTTON_MIDDLE)
        ) {
            return Clutter.EVENT_PROPAGATE;
        }
        return undefined; // Don't handle if not actually context usage
    }

    #onPressWindow(button) {
        switch (button) {
            case Clutter.BUTTON_PRIMARY:
            case Clutter.BUTTON_SECONDARY:
                this._toggleMenu();
                return Clutter.EVENT_STOP;
            case Clutter.BUTTON_MIDDLE:
                if (this._isWindowButton) {
                    return Clutter.EVENT_PROPAGATE;
                } else if (this._isTitleButton) {
                    this._toggleMenu();
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            default:
                if (!this._isContextButton) {
                    this._toggleMenu();
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
        }
    }

    _onLongPress() {
        return this._onPress({
            // Simulate secondary button press
            type: () => Clutter.EventType.BUTTON_PRESS,
            get_button: () => Clutter.BUTTON_SECONDARY,
        });
    }

    _onClick(event, isGesture = false) {
        let button = event.get_button();
        if (!isGesture && event.type() === Clutter.EventType.TOUCH_END) {
            button = Clutter.BUTTON_PRIMARY;
        }

        // Context button functionality
        if (this._isContextButton) {
            switch (button) {
                case 8: // Back button
                    // Simulate scroll up on workspace indicator
                    Main.wm.handleWorkspaceScroll({
                        type: () => Clutter.EventType.SCROLL,
                        get_scroll_direction: () => Clutter.ScrollDirection.UP,
                    });
                    return Clutter.EVENT_STOP;
                case 9: // Forward button
                    // Simulate scroll down on workspace indicator
                    Main.wm.handleWorkspaceScroll({
                        type: () => Clutter.EventType.SCROLL,
                        get_scroll_direction: () =>
                            Clutter.ScrollDirection.DOWN,
                    });
                    return Clutter.EVENT_STOP;
            }
            let ret = this.#onClickContext(button);
            if (ret !== undefined) {
                return ret;
            }
            // Not context button usage, fall through
        }

        // Window/title button functionality
        return this.#onClickWindow(button);
    }

    #onClickContext(button) {
        if (
            this._focusWindow === null ||
            button === Clutter.BUTTON_PRIMARY ||
            (!this._isTitleButton &&
                !(
                    this._isWindowButton &&
                    (button === Clutter.BUTTON_SECONDARY ||
                        button === Clutter.BUTTON_MIDDLE)
                )) ||
            (this._isTitleButton &&
                !this._isWindowButton &&
                button === Clutter.BUTTON_MIDDLE)
        ) {
            return this._onClickContextOverview();
        }
        return undefined; // Don't handle if not actually context usage
    }

    _onClickContextOverview() {
        if (!Main.overview.closing) {
            if (Main.overview.visible) {
                const showAppsButton = Main.overview.dash.showAppsButton;
                if (this._isWindowsToggle && showAppsButton.checked) {
                    this._hideApps(showAppsButton);
                } else if (!this._isDesktopToggle && !showAppsButton.checked) {
                    showAppsButton.checked = true;
                } else if (!Main.overview.animationInProgress) {
                    Main.overview.hide();
                }
            } else {
                Main.overview.showApps();
            }
        }
        return Clutter.EVENT_STOP;
    }

    #onClickWindow(button) {
        switch (button) {
            case Clutter.BUTTON_PRIMARY:
            case Clutter.BUTTON_SECONDARY:
                // Already handled on press
                return Clutter.EVENT_STOP;
            case Clutter.BUTTON_MIDDLE:
                if (this._isWindowButton) {
                    if (this._focusWindow?.can_close()) {
                        this._focusWindow.delete(global.get_current_time());
                    }
                    return Clutter.EVENT_STOP;
                } else if (this._isTitleButton) {
                    // Already handled on press
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            default:
                if (!this._isContextButton) {
                    // Already handled on press
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
        }
    }

    _onScroll(event) {
        switch (event.get_scroll_direction()) {
            case Clutter.ScrollDirection.UP:
            case Clutter.ScrollDirection.DOWN:
                if (Main.overview.visible) {
                    return this.#onScrollOverview(event);
                }
                return this.#onScrollDesktop(event);
            case Clutter.ScrollDirection.LEFT:
            case Clutter.ScrollDirection.RIGHT:
                if (this._isContextButton) {
                    return Main.wm.handleWorkspaceScroll(event);
                }
                break;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    #onScrollDesktop(event) {
        switch (event.get_scroll_direction()) {
            case Clutter.ScrollDirection.UP:
                if (!this._isWindowButton || !this._isDesktopScroll) {
                    if (this._isContextButton) {
                        return Main.wm.handleWorkspaceScroll(event);
                    }
                    return Clutter.EVENT_PROPAGATE;
                } else if (this._focusWindow?.can_maximize()) {
                    if (GNOME_POST_49) {
                        // For GNOME 49+ maximize() is used without MaximizeFlags
                        this._focusWindow.maximize();
                    } else {
                        // For GNOME 49+, maximize() is used without flags (above),
                        // but for older GNOME versions use it with Meta.MaximizeFlags.BOTH
                        this._focusWindow.maximize.call(
                            this._focusWindow,
                            Meta.MaximizeFlags.BOTH
                        );
                    }
                }
                break;
            case Clutter.ScrollDirection.DOWN:
                if (!this._isWindowButton || !this._isDesktopScroll) {
                    if (this._isContextButton) {
                        return Main.wm.handleWorkspaceScroll(event);
                    }
                    return Clutter.EVENT_PROPAGATE;
                } else if (
                    this._focusWindow &&
                    (GNOME_POST_49
                        ? // GNOME 49+ has get_maximize_flags()
                          this._focusWindow.get_maximize_flags() !== 0
                        : // For GNOME 49+, get_maximize_flags() is used (above),
                          // but for older GNOME versions use get_maximized()
                          this._focusWindow.get_maximized.call(
                              this._focusWindow
                          ))
                ) {
                    // GNOME 46-48 has get_maximized().
                    // GNOME 49 has is_maximized() (48+) and get_maximize_flags() (49+).
                    // get_maximize_flags() is better because it is non-zero both for full and
                    // either vertical/horizontal maximization, is_maximized() only for full.
                    if (GNOME_POST_49) {
                        // For GNOME 49+ unmaximize() is used without MaximizeFlags
                        this._focusWindow.unmaximize();
                    } else {
                        // For GNOME 49+, maximize() is used without flags (above),
                        // but for older GNOME versions use it with Meta.MaximizeFlags.BOTH
                        this._focusWindow.unmaximize.call(
                            this._focusWindow,
                            Meta.MaximizeFlags.BOTH
                        );
                    }
                }
                break;
        }
        return Clutter.EVENT_STOP;
    }

    #onScrollOverview(event) {
        if (!this._isContextButton) {
            return Clutter.EVENT_PROPAGATE;
        } else if (!this._isOverviewScroll) {
            return Main.wm.handleWorkspaceScroll(event);
        } else if (!Main.overview.closing) {
            const showAppsButton = Main.overview.dash.showAppsButton;
            switch (event.get_scroll_direction()) {
                case Clutter.ScrollDirection.UP:
                    if (!showAppsButton.checked) {
                        showAppsButton.checked = true;
                    }
                    break;
                case Clutter.ScrollDirection.DOWN:
                    if (showAppsButton.checked) {
                        this._hideApps(showAppsButton);
                    }
                    break;
            }
        }
        return Clutter.EVENT_STOP;
    }

    _hideApps(showAppsButton) {
        // Dash to Dock's docking.js sets _fromDesktop = true to indicate that
        // the apps button should close the overview and not just the app grid
        if (showAppsButton._fromDesktop === true) {
            showAppsButton._fromDesktop = false;
        }
        showAppsButton.checked = false;
    }

    _superVFunc(name, defaultRet, ...args) {
        let isSuperVFuncImpl = this._isSuperVFuncImpl;
        if (isSuperVFuncImpl === undefined) {
            isSuperVFuncImpl = {};
            this._isSuperVFuncImpl = isSuperVFuncImpl;
        }
        let isImpl = isSuperVFuncImpl[name];
        if (isImpl === undefined) {
            isImpl = false;
            try {
                isImpl = !!super[name];
            } catch {
                // Virtual function not implemented
            }
            isSuperVFuncImpl[name] = isImpl;
        }
        if (isImpl) {
            return super[name].apply(this, args);
        }
        return defaultRet;
    }

    vfunc_enter_event(event) {
        this._isHover = true;

        // Keep original functionality working (e.g., hover and click)
        return this._superVFunc(
            'vfunc_enter_event',
            Clutter.EVENT_PROPAGATE,
            event
        );
    }

    vfunc_leave_event(event) {
        this._isHover = false;
        if (typeof this._longPressTimeout === 'number') {
            GLib.source_remove(this._longPressTimeout);
            this._longPressTimeout = null;
        }
        return this._superVFunc(
            'vfunc_leave_event',
            Clutter.EVENT_PROPAGATE,
            event
        );
    }

    vfunc_button_press_event(event) {
        let ret = this._onPress(event);
        if (ret !== Clutter.EVENT_PROPAGATE) {
            return ret;
        }
        this.#startLongPressTimeout();
        return this._superVFunc(
            'vfunc_button_press_event',
            Clutter.EVENT_PROPAGATE,
            event
        );
    }

    vfunc_button_release_event(event) {
        this.#stopLongPressTimeout();
        if (!this.hover) {
            this._isHover = false;
        } else {
            if (this._longPressHandled) {
                return Clutter.EVENT_STOP;
            }
            // Implemented using ClickGesture in GNOME 49+
            // Manually implement click gestures for older GNOME versions because
            // ClickAction disrupted vfunc calls
            if (!CLICK_GESTURE) {
                let ret = this._onClick(event);
                if (ret !== Clutter.EVENT_PROPAGATE) {
                    return ret;
                }
            }
        }
        return this._superVFunc(
            'vfunc_button_release_event',
            Clutter.EVENT_PROPAGATE,
            event
        );
    }

    vfunc_touch_event(event) {
        if (this._isX11) {
            // On X11, touch is handled as button press/release
            return Clutter.EVENT_STOP;
        }
        switch (event.type()) {
            case Clutter.EventType.TOUCH_BEGIN:
                {
                    let ret = this._onPress(event);
                    if (ret !== Clutter.EVENT_PROPAGATE) {
                        return ret;
                    }
                }
                this.#startLongPressTimeout();
                break;
            case Clutter.EventType.TOUCH_END:
                this.#stopLongPressTimeout();
                if (!this.hover) {
                    this._isHover = false;
                } else {
                    if (this._longPressHandled) {
                        return Clutter.EVENT_STOP;
                    }
                    // Implemented using ClickGesture in GNOME 49+
                    if (!CLICK_GESTURE) {
                        let ret = this._onClick(event);
                        if (ret !== Clutter.EVENT_PROPAGATE) {
                            return ret;
                        }
                    }
                }
                break;
        }
        return this._superVFunc(
            'vfunc_touch_event',
            Clutter.EVENT_PROPAGATE,
            event
        );
    }

    #startLongPressTimeout() {
        if (CLICK_GESTURE) {
            // Implemented using LongPressGesture in GNOME 49+
            return;
        }
        this.#stopLongPressTimeout();
        this._longPressTimeout = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            Clutter.Settings.get_default().longPressDuration,
            () => {
                this.#stopLongPressTimeout();
                if (this._focusWindow) {
                    let ret = this._onLongPress();
                    this._longPressHandled = ret !== Clutter.EVENT_PROPAGATE;
                }
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    #stopLongPressTimeout() {
        if (this._longPressTimeout !== null) {
            GLib.source_remove(this._longPressTimeout);
            this._longPressTimeout = null;
            this._longPressHandled = false;
        }
    }

    vfunc_scroll_event(event) {
        return this._onScroll(event);
    }

    vfunc_event(/* event */) {
        // Necessary to override implementation by PanelMenu.Button
        // which exists in pre GNOME 49
        return Clutter.EVENT_PROPAGATE;
    }

    vfunc_map() {
        this._superVFunc('vfunc_map');
        if (this._isDirty) {
            this.#update(true, true, true);
        }
    }
}
