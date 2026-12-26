include $(TOPDIR)/rules.mk

PKG_NAME:=luci-theme-aurora
PKG_VERSION:=1.4.0
PKG_RELEASE:=20260920
PKG_SOURCE_VERSION:=84c27b66952e6fc4be60128067a6b88bfd34afb5
PKG_SOURCE:=luci-theme-aurora-$(PKG_SOURCE_VERSION).tar.gz
PKG_SOURCE_URL:=https://codeload.github.com/eamonxg/luci-theme-aurora/tar.gz/
PKG_SOURCE_URL_FILE:=$(PKG_SOURCE_VERSION)
PKG_HASH:=22e8c460f9a485245d1851f2755768702bb91a15fda9a2cdb76d560c2ade1c0c
PKG_BUILD_DIR:=$(BUILD_DIR)/luci-theme-aurora-$(PKG_SOURCE_VERSION)
PKG_LICENSE:=Apache-2.0
PKG_LICENSE_FILES:=LICENSE

include $(INCLUDE_DIR)/package.mk

define Package/luci-theme-aurora
  SECTION:=luci
  CATEGORY:=LuCI
  SUBMENU:=Themes
  TITLE:=Aurora theme
  DEPENDS:=+luci-base
  PKGARCH:=all
endef

define Build/Compile
endef

define Package/luci-theme-aurora/install
	$(INSTALL_DIR) $(1)/www $(1)/usr/share/ucode/luci $(1)/etc/uci-defaults $(1)/usr/share/licenses/luci-theme-aurora
	$(CP) $(PKG_BUILD_DIR)/htdocs/. $(1)/www/
	$(CP) $(PKG_BUILD_DIR)/ucode/. $(1)/usr/share/ucode/luci/
	$(INSTALL_DATA) $(PKG_BUILD_DIR)/LICENSE $(1)/usr/share/licenses/luci-theme-aurora/LICENSE
	$(INSTALL_BIN) ./files/defaults $(1)/etc/uci-defaults/30_luci-theme-aurora
endef

$(eval $(call BuildPackage,luci-theme-aurora))
