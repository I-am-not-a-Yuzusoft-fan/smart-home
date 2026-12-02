package homekit

import (
	"context"
	"fmt"
	"log"
	"net"
	"strconv"
	"strings"
	"time"

	"github.com/miekg/dns"
	"github.com/shabunin/dnssd"

	"github.com/I-am-not-a-Yuzusoft-fan/smart-home/backend/device"
)

type mdnsServiceInfo struct {
	Name string
	Port int
	Text map[string]string
}

// queryUnicastMDNS 直接向配件 IP:5353 发一次单播 mDNS 查询。
//
// 有些 HomeKit 配件（如 MJTD01SYL）不主动发组播广告，但对单播查询有响应；
// 这比依赖 _hap._tcp 浏览更可靠。QU 位要求单播响应。
func queryUnicastMDNS(ip string, timeout time.Duration) (mdnsServiceInfo, error) {
	if timeout <= 0 {
		timeout = 800 * time.Millisecond
	}
	message := new(dns.Msg)
	message.SetQuestion("_hap._tcp.local.", dns.TypePTR)
	// mDNS 查询不要 RD 位、ID 用 0；部分配件对带 RD/非零 ID 的查询不响应。
	message.Id = 0
	message.RecursionDesired = false
	message.Question[0].Qclass = dns.ClassINET | 0x8000 // QU: unicast response
	client := &dns.Client{Net: "udp", Timeout: timeout}
	response, _, err := client.Exchange(message, net.JoinHostPort(ip, "5353"))
	if err != nil {
		return mdnsServiceInfo{}, err
	}

	var instance string
	var servicePort int
	var text map[string]string
	for _, answer := range response.Answer {
		switch record := answer.(type) {
		case *dns.PTR:
			if instance == "" {
				instance = record.Ptr
			}
		case *dns.SRV:
			if servicePort == 0 {
				servicePort = int(record.Port)
			}
		case *dns.TXT:
			if text == nil {
				text = map[string]string{}
				for _, item := range record.Txt {
					key, value, ok := strings.Cut(item, "=")
					if ok {
						text[key] = value
					} else {
						text[item] = ""
					}
				}
			}
		}
	}
	if instance == "" {
		return mdnsServiceInfo{}, fmt.Errorf("未找到 _hap._tcp PTR")
	}
	name := strings.TrimSuffix(instance, "._hap._tcp.local.")
	if name == instance {
		name = strings.TrimSuffix(instance, ".")
	}
	if servicePort == 0 {
		servicePort = 80
	}
	if text == nil {
		text = map[string]string{}
	}
	return mdnsServiceInfo{Name: name, Port: servicePort, Text: text}, nil
}

func loopbackInterfaceName() string {
	interfaces, err := net.Interfaces()
	if err != nil {
		return ""
	}
	for _, iface := range interfaces {
		if iface.Flags&net.FlagLoopback != 0 {
			return iface.Name
		}
	}
	return ""
}

// EnsureProxy 为“不主动组播”的配件在 loopback 上注册一个 mDNS 代理。
//
// 代理只广告到 loopback，不会让 Apple Home/局域网其它控制器看到；HAP 浏览
// 进程能在本机发现它，并连接到真实的配件 IP/端口。注册前先单播询问配件
// 的 TXT/端口，保证 id 与本地 pairing store 匹配。
func (c *hkClient) EnsureProxy(ip string, port int) error {
	parsed := net.ParseIP(strings.TrimSpace(ip))
	if parsed == nil {
		return device.NewValidationError("HomeKit 绑定 IP 格式不正确")
	}
	if port <= 0 {
		port = 80
	}
	key := net.JoinHostPort(ip, strconv.Itoa(port))
	c.proxyMu.Lock()
	if c.proxies != nil && c.proxies[key] {
		c.proxyMu.Unlock()
		return nil
	}
	c.proxyMu.Unlock()

	info, err := queryUnicastMDNS(ip, time.Second)
	if err != nil {
		return fmt.Errorf("查询配件 mDNS 失败: %w", err)
	}
	loopback := loopbackInterfaceName()
	if loopback == "" {
		return fmt.Errorf("找不到 loopback 接口")
	}
	if info.Port > 0 {
		port = info.Port
	}

	service, err := dnssd.NewService(dnssd.Config{
		Name:   info.Name,
		Type:   "_hap._tcp",
		Domain: "local",
		Port:   port,
		IPs:    []net.IP{parsed},
		Ifaces: []string{loopback},
		Text:   info.Text,
	})
	if err != nil {
		return fmt.Errorf("创建 mDNS 代理服务失败: %w", err)
	}

	c.proxyMu.Lock()
	defer c.proxyMu.Unlock()
	if c.proxies == nil {
		c.proxies = make(map[string]bool)
	}
	key = net.JoinHostPort(ip, strconv.Itoa(port))
	if c.proxies[key] {
		return nil
	}
	if c.responder == nil {
		responder, err := dnssd.NewResponder()
		if err != nil {
			return fmt.Errorf("创建 mDNS responder 失败: %w", err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		c.proxyCtx = ctx
		c.proxyCancel = cancel
		c.responder = responder
		go func() { _ = responder.Respond(ctx) }()
	}
	if _, err := c.responder.Add(service); err != nil {
		return fmt.Errorf("注册 mDNS 代理失败: %w", err)
	}
	c.proxies[key] = true
	log.Printf("homekit: 已为 %s:%d 注册 loopback mDNS 代理 (%s)", ip, port, info.Name)
	return nil
}
