package homeharness

import (
	"regexp"
	"strings"
)

// Missing arguments and requests to wait are turn-level constraints. Apply
// before skill selection in both chat modes. Neither an ellipsis on its own
// nor a short but complete follow-up (e.g. "左边") makes a turn incomplete.
var openArgument = regexp.MustCompile(`(?:[放摆搁移换挪拖搬拉][动置]?[到至去在往向]|(?:调[整高低]?|设置?|改|换)[成为到至]|(?:请|帮我|再)[把将]|旋转|靠近|然后|(?:^|[^方朝倾意走动取趋面])向|(?:^|[^向以过往交])往)(?:嗯|呃|额|那个|这个)*$`)

// Check a stranded word before collapsing dictation boundaries. Removing
// the pause in “小玩意，向…” would turn the last two characters into “意向”.
var strandedDirection = regexp.MustCompile(`(?:^|[，,、。…\s])(?:往|向)(?:[，,、。…\s]|嗯|呃|额|那个|这个)*$`)
var interrupted = regexp.MustCompile(`没[说讲]完|(?:先听我|等我)[说讲]完?$|^先?(?:等一?下|等会儿?|稍等(?:一下)?|打住|停一下|等等)$`)
var skipPause = strings.NewReplacer("，", "", ",", "", "…", "")

// A separate last clause retracts this request. An earlier “算了” followed
// by a replacement is not a retraction of the new clause. Do not interpret
// “取消定时任务” or a question about a cancellation as an undo.
var withdrawal = regexp.MustCompile(`(?:^|[，,、。…！!；;：:\s]|还是|要不)(?:嗯|哎呀?|呃|那|啊|就|先|还是|干脆)*(?:算了|不用了|不要了|不弄了|不改了|不动了|不绑了|别弄了|当我没说|取消吧|取消这次(?:请求|操作|指令)?)(?:吧|啊|呀|啦)?[。!！….,，\s]*$`)

func Withdrawn(text string) bool { return withdrawal.MatchString(text) }

const WithdrawReply = "这条指令未执行。之前已经生效的设置保持不变。"

func awaitingDetails(text string) bool {
	if strings.HasPrefix(text, "$") {
		if fields := strings.Fields(text); len(fields) > 1 {
			text = strings.TrimPrefix(text, fields[0])
		}
	}
	if strandedDirection.MatchString(text) {
		return true
	}
	s := strings.TrimRight(strings.Join(strings.Fields(text), ""), "。…,.，、!！—")
	s = skipPause.Replace(s)
	return interrupted.MatchString(s) || openArgument.MatchString(s)
}

func (t Turn) Waiting() bool { return t.waiting && !t.explaining }

// If a provider nevertheless proposed an action, discard it completely.
// No fields from an untrusted suggestion belong in the conversation.
const WaitReply = "这一步未执行。你可以接着说，我会沿用前面说清的条件。"
