include $(TOPDIR)/rules.mk

PKG_NAME:=c8-cellular
PKG_RELEASE:=36
include $(INCLUDE_DIR)/package.mk

define Package/c8-cellular
  SECTION:=net
  CATEGORY:=Network
  TITLE:=NRadio C8-660 cellular management
  DEPENDS:=@TARGET_mediatek_filogic +python3 +python3-pyserial +sms-tool +uqmi +luci-base +luci-proto-qmi +ip-full +ca-bundle +luci-lib-cellular-ui +firewall4 +ttyd
endef

define Build/Compile
endef

define Package/c8-cellular/conffiles
/etc/config/c8cell
endef

define Package/c8-cellular/install
	$(INSTALL_DIR) $(1)/usr/lib/c8 $(1)/usr/libexec/rpcd $(1)/etc/init.d $(1)/etc/config $(1)/etc/uci-defaults
	$(INSTALL_BIN) ./files/nas_qos.py $(1)/usr/lib/c8/nas_qos.py
	$(INSTALL_DATA) ./files/pressure.py $(1)/usr/lib/c8/pressure.py
	$(INSTALL_DIR) $(1)/etc/sysctl.d
	$(INSTALL_DATA) ./files/memory.conf $(1)/etc/sysctl.d/85-c8-memory.conf
	$(INSTALL_BIN) ./files/memory-defaults $(1)/etc/uci-defaults/94-c8-memory
	$(INSTALL_BIN) ./files/nas-qos-init $(1)/etc/init.d/c8nasqos
	$(INSTALL_DIR) $(1)/etc/hotplug.d/iface
	$(INSTALL_BIN) ./files/nas-qos-hotplug $(1)/etc/hotplug.d/iface/94-c8-nas-qos
	$(INSTALL_BIN) ./files/cellular.py $(1)/usr/lib/c8/cellular.py
	$(INSTALL_DATA) ./files/forwarding.py $(1)/usr/lib/c8/forwarding.py
	$(INSTALL_BIN) ./files/extras.py $(1)/usr/lib/c8/extras.py
	$(INSTALL_BIN) ./files/nat6.py $(1)/usr/lib/c8/nat6.py
	$(INSTALL_BIN) ./files/nat6-init $(1)/etc/init.d/c8nat6
	$(INSTALL_BIN) ./files/ttl.py $(1)/usr/lib/c8/ttl.py
	$(INSTALL_BIN) ./files/optimizer.py $(1)/usr/lib/c8/optimizer.py
	$(INSTALL_DATA) ./files/placement.py $(1)/usr/lib/c8/placement.py
	$(INSTALL_DATA) ./files/llm.py $(1)/usr/lib/c8/llm.py
	$(INSTALL_DATA) ./files/wifi.py $(1)/usr/lib/c8/wifi.py
	$(INSTALL_BIN) ./files/ttl-init $(1)/etc/init.d/c8ttl
	$(INSTALL_DIR) $(1)/usr/share/nftables.d/chain-pre/mangle_postrouting
	$(INSTALL_DATA) ./files/ttl-include $(1)/usr/share/nftables.d/chain-pre/mangle_postrouting/85-c8-cellular-ttl.nft
	$(INSTALL_DIR) $(1)/usr/share/nftables.d/chain-pre/srcnat
	$(INSTALL_DATA) ./files/nat6-include $(1)/usr/share/nftables.d/chain-pre/srcnat/80-c8-cellular.nft
	$(INSTALL_DIR) $(1)/usr/share/nftables.d/chain-pre/mangle_prerouting
	$(INSTALL_DATA) ./files/nat6-reply-include $(1)/usr/share/nftables.d/chain-pre/mangle_prerouting/80-c8-cellular.nft
	$(INSTALL_BIN) ./files/c8term $(1)/usr/libexec/rpcd/c8term
	$(INSTALL_BIN) ./files/terminal-login $(1)/usr/libexec/c8-terminal-login
	$(INSTALL_BIN) ./files/terminal-defaults $(1)/etc/uci-defaults/96-c8-terminal
	$(INSTALL_DIR) $(1)/etc/hotplug.d/iface
	$(INSTALL_BIN) ./files/terminal-hotplug $(1)/etc/hotplug.d/iface/95-c8-terminal
	$(INSTALL_BIN) ./files/rpc $(1)/usr/libexec/rpcd/c8.cellular
	$(INSTALL_BIN) ./files/init $(1)/etc/init.d/c8cell
	$(INSTALL_BIN) ./files/defaults $(1)/etc/uci-defaults/95-c8-cellular
	$(INSTALL_CONF) ./files/config $(1)/etc/config/c8cell
	$(INSTALL_DIR) $(1)/usr/share/luci/menu.d $(1)/usr/share/rpcd/acl.d $(1)/www/luci-static/resources/view
	$(INSTALL_DATA) ./files/menu.json $(1)/usr/share/luci/menu.d/c8-cellular.json
	$(INSTALL_DATA) ./files/acl.json $(1)/usr/share/rpcd/acl.d/c8-cellular.json
	$(foreach route,sim locks sms sms-forward device settings traffic simcard,sed 's/@route@/$(route)/g' ./files/page.js.in > $(1)/www/luci-static/resources/view/c8cell_$(subst -,_,$(route)).js && ) true
	$(INSTALL_DATA) ./files/terminal.js $(1)/www/luci-static/resources/view/c8cell_terminal.js
	$(INSTALL_DATA) ./files/at.js $(1)/www/luci-static/resources/view/c8cell_at.js
	$(INSTALL_DATA) ./files/ttl.js $(1)/www/luci-static/resources/view/c8cell_ttl.js
	$(INSTALL_DATA) ./files/optimizer.js $(1)/www/luci-static/resources/view/c8cell_optimizer.js
	$(INSTALL_DATA) ./files/placement.js $(1)/www/luci-static/resources/view/c8cell_placement.js
	$(INSTALL_DIR) $(1)/www/luci-static/resources/c8cell
	$(INSTALL_DATA) ./files/optimizer.css $(1)/www/luci-static/resources/c8cell/optimizer.css
	$(INSTALL_DIR) $(1)/www/luci-static/resources/c8cell
	$(INSTALL_DATA) ./files/common.js $(1)/www/luci-static/resources/c8cell/dashboard.js
	$(INSTALL_DATA) ./files/traffic.js $(1)/www/luci-static/resources/c8cell/traffic.js
	$(INSTALL_DATA) ./files/adapter.js $(1)/www/luci-static/resources/c8cell/adapter.js
	$(INSTALL_DATA) ./files/at.css $(1)/www/luci-static/resources/c8cell/at.css
	$(INSTALL_DATA) ./files/c8cell.css $(1)/www/luci-static/resources/c8cell/dashboard.css
	$(INSTALL_DATA) ./files/overview.js $(1)/www/luci-static/resources/view/c8cell_home.js
	$(INSTALL_DATA) ./files/home.css $(1)/www/luci-static/resources/c8cell/home.css
	$(INSTALL_DATA) ./files/view.js $(1)/www/luci-static/resources/c8cell/pages.js
	$(INSTALL_DIR) $(1)/lib/upgrade/keep.d
	echo '/etc/c8-cellular/' > $(1)/lib/upgrade/keep.d/c8-cellular
endef

define Package/luci-lib-cellular-ui
  SECTION:=luci
  CATEGORY:=LuCI
  SUBMENU:=Libraries
  TITLE:=Reusable LuCI components for cellular dashboards
  DEPENDS:=+luci-base
  PKGARCH:=all
endef

define Package/luci-lib-cellular-ui/install
	$(INSTALL_DIR) $(1)/www/luci-static/resources/cellular
	$(INSTALL_DATA) ./files/ui-kit.js $(1)/www/luci-static/resources/cellular/ui-kit.js
	$(INSTALL_DATA) ./files/ui-kit.css $(1)/www/luci-static/resources/cellular/ui-kit.css
endef

$(eval $(call BuildPackage,luci-lib-cellular-ui))
$(eval $(call BuildPackage,c8-cellular))
