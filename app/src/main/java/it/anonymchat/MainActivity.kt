package it.anonymchat

import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Intent
import android.os.PersistableBundle
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.os.Bundle
import android.text.InputFilter
import android.text.InputType
import android.text.SpannableString
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.view.ActionMode
import android.view.Gravity
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.view.WindowInsets
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.view.textclassifier.TextClassifier
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.Switch
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import com.google.zxing.BarcodeFormat
import com.google.zxing.client.android.Intents
import com.google.zxing.qrcode.QRCodeWriter
import com.journeyapps.barcodescanner.CaptureActivity
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import kotlin.math.roundToInt

class MainActivity : ComponentActivity() {
    private lateinit var controller: ChatController
    private lateinit var screen: LinearLayout
    private var phase: ChatPhase? = null
    private var status: TextView? = null
    private var endpoint = ""
    private var qrSlot: FrameLayout? = null
    private var displayedInvite: String? = null
    private var messageScroll: ScrollView? = null
    private var messageList: LinearLayout? = null
    private var emptyMessage: TextView? = null
    private var composer: EditText? = null
    private var sendButton: ImageButton? = null
    private var renderedMessages = emptyList<ChatMessage>()
    private var pendingDraft: String? = null
    private var dialog: AlertDialog? = null
    private var scanning = false
    private var useTor = false
    private var copiedLink: String? = null

    private val scanner = registerForActivityResult(ScanContract()) { result ->
        scanning = false
        val invite = result.contents
        if (invite != null && phase == ChatPhase.HOME) {
            controller.join(invite, useTor)
        } else if (result.originalIntent?.getBooleanExtra(
                Intents.Scan.MISSING_CAMERA_PERMISSION, false
            ) == true
        ) {
            showStatus(getString(R.string.ui_camera_required))
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        super.onCreate(savedInstanceState)
        val root = FrameLayout(this).apply {
            background = GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM,
                intArrayOf(color(R.color.app_background), color(R.color.app_bottom)))
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
            importantForContentCapture = View.IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS
        }
        window.setDecorFitsSystemWindows(false)
        root.setOnApplyWindowInsetsListener { view, insets ->
            val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
            val keyboard = insets.getInsets(WindowInsets.Type.ime())
            view.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, keyboard.bottom))
            insets
        }

        screen = object : LinearLayout(this) {
            override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
                val width = minOf(MeasureSpec.getSize(widthMeasureSpec), dp(640))
                super.onMeasure(MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY), heightMeasureSpec)
            }
        }.apply { orientation = LinearLayout.VERTICAL }
        root.addView(screen, FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT,
            Gravity.TOP or Gravity.CENTER_HORIZONTAL
        ))
        setContentView(root)
        render(ChatState(phase = ChatPhase.HOME))
        controller = ChatController(::render)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when (phase) {
                    ChatPhase.ACTIVE -> confirmClose()
                    ChatPhase.CONNECTING, ChatPhase.WAITING -> controller.close()
                    else -> finish()
                }
            }
        })
    }

    override fun onDestroy() {
        dialog?.dismiss()
        controller.shutdown()
        super.onDestroy()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        // A pending scanner result can contain the invitation secret.
        outState.clear()
    }

    private fun render(state: ChatState) {
        if (state.phase != ChatPhase.WAITING) copiedLink?.let { link ->
            // Once the chat starts, or ends, a copied link is useless: take it out of the clipboard.
            forgetClipboard(link)
            copiedLink = null
        }
        if (phase != state.phase) {
            dialog?.dismiss()
            dialog = null
            screen.removeAllViews()
            status = null
            qrSlot = null
            displayedInvite = null
            messageScroll = null
            messageList = null
            emptyMessage = null
            composer = null
            sendButton = null
            renderedMessages = emptyList()
            pendingDraft = null
            phase = state.phase
            when (state.phase) {
                ChatPhase.HOME -> buildHome()
                ChatPhase.CONNECTING, ChatPhase.WAITING -> buildWaiting(state.phase)
                ChatPhase.ACTIVE -> buildChat()
            }
        }

        if (state.phase == ChatPhase.WAITING && displayedInvite != state.invite) {
            val slot = checkNotNull(qrSlot)
            slot.removeAllViews()
            displayedInvite = state.invite
            state.invite?.let { buildInvite(slot, it, state.link) }
        }
        if (state.phase == ChatPhase.ACTIVE) {
            val delivered = state.messages.size > renderedMessages.size &&
                state.messages.lastOrNull()?.let { it.outgoing && it.text == pendingDraft } == true
            renderMessages(state.messages)
            if (delivered) {
                val input = checkNotNull(composer)
                if (input.text.toString() == pendingDraft) input.text.clear()
            }
            if (!state.sending) pendingDraft = null
            sendButton?.isEnabled = !state.sending
            sendButton?.alpha = if (state.sending) 0.55f else 1f
        }
        val displayStatus = state.status ?: if (state.sending) getString(R.string.ui_sending) else null
        val error = state.status != null && (state.phase == ChatPhase.HOME || state.phase == ChatPhase.ACTIVE)
        showStatus(displayStatus, error)
    }

    private fun buildHome() {
        val body = scrollBody()
        body.addView(artwork(R.drawable.anonymchat_hood), LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, dp(218)
        ).apply { topMargin = dp(8) })
        body.addView(wordmark(44).apply {
            gravity = Gravity.CENTER
            isAccessibilityHeading = true
        }, row())
        body.addView(label(R.string.ui_home_title, 18, bold = true).apply {
            gravity = Gravity.CENTER
        }, row(top = 4))

        body.addView(artwork(R.drawable.anonymchat_streaks).apply { scaleType = ImageView.ScaleType.FIT_XY },
            LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(132)).apply {
                setMargins(-dp(24), dp(6), -dp(24), 0)
            })
        body.addView(statusLabel(), row(top = 8))
        body.addView(action(R.string.ui_create, icon = R.drawable.ic_private_mask, click = ::configureServer), row(top = 4))
        body.addView(orDivider(), row(top = 14))
        body.addView(action(R.string.ui_scan, primary = false, icon = R.drawable.ic_private_scan, click = ::scanInvite),
            row(top = 14))
        body.addView(action(R.string.ui_open_link, primary = false, click = ::openLink), row(top = 12))
        body.addView(Switch(this).apply {
            setText(R.string.ui_tor)
            textSize = 15f
            setTextColor(color(R.color.app_text))
            isChecked = useTor
            setOnCheckedChangeListener { _, checked -> useTor = checked }
        }, row(top = 18))
        body.addView(label(R.string.ui_tor_hint, 13, R.color.app_muted), row(top = 2))
        body.addView(action(R.string.ui_guide, primary = false, click = ::showGuide), row(top = 16))
        body.addView(LinearLayout(this).apply {
            gravity = Gravity.CENTER
            addView(artwork(R.drawable.ic_private_lock), LinearLayout.LayoutParams(dp(25), dp(25)))
            addView(column().apply {
                addView(label(R.string.ui_no_account, 13))
                addView(label(R.string.ui_chat_protection, 13, R.color.app_muted))
            }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT).apply { marginStart = dp(9) })
        }, row(top = 20))
    }

    private fun buildWaiting(phase: ChatPhase) {
        val body = scrollBody()
        body.addView(brand())
        val title = if (phase == ChatPhase.CONNECTING) R.string.ui_connecting else R.string.ui_waiting
        body.addView(label(title, 32, bold = true, heading = true), row(top = 34))
        body.addView(statusLabel(), row(top = 10))
        if (phase == ChatPhase.WAITING) {
            qrSlot = FrameLayout(this)
            body.addView(qrSlot, row(top = 18))
        } else {
            val progress = ProgressBar(this).apply {
                indeterminateTintList = ColorStateList.valueOf(color(R.color.app_accent))
                importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            }
            body.addView(progress, LinearLayout.LayoutParams(dp(32), dp(32)).apply { topMargin = dp(24) })
        }
        body.addView(action(R.string.ui_cancel, primary = false) { controller.close() }, row(top = 20))
    }

    private fun buildInvite(slot: FrameLayout, invitation: String, link: String?) {
        val card = card()
        card.addView(label(R.string.ui_invite, 20, bold = true, heading = true))
        val qr = InvitationQrView(this, invitation).apply {
            contentDescription = getString(R.string.ui_qr_description)
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
        }
        card.addView(qr, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(260)).apply {
            topMargin = dp(16)
        })
        card.addView(label(R.string.ui_qr_safety, 15, R.color.app_muted), row(top = 16))
        if (link != null) {
            card.addView(label(R.string.ui_link_title, 15, bold = true), row(top = 20))
            card.addView(action(R.string.ui_share_link) { shareLink(link) }, row(top = 10))
            card.addView(action(R.string.ui_copy_link, primary = false) { copyLink(link) }, row(top = 10))
            card.addView(label(R.string.ui_link_safety, 13, R.color.app_muted), row(top = 10))
        }
        slot.addView(card)
    }

    private fun buildChat() {
        val toolbar = LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(6), dp(8), dp(16), dp(8))
            setBackgroundColor(color(R.color.app_background))
        }
        toolbar.addView(iconButton(R.drawable.ic_private_back, R.string.ui_close, primary = false, click = ::confirmClose),
            LinearLayout.LayoutParams(dp(48), dp(48)))
        toolbar.addView(artwork(R.drawable.anonymchat_hood).apply {
            background = shape(R.color.app_surface, 20, R.color.app_outline)
            setPadding(dp(2), dp(2), dp(2), dp(2))
        }, LinearLayout.LayoutParams(dp(40), dp(40)))
        val title = column().apply {
            addView(label(R.string.ui_chat_title, 18, bold = true, heading = true))
            addView(label(R.string.ui_chat_protection, 12, R.color.app_cyan), row(top = 2))
        }
        toolbar.addView(title, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
            marginStart = dp(10)
        })
        screen.addView(toolbar)
        screen.addView(rule(), LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(1)))

        val scroll = ScrollView(this).apply {
            isFillViewport = true
            clipToPadding = false
            isVerticalScrollBarEnabled = false
        }
        val messages = column().apply { setPadding(dp(16), dp(18), dp(16), dp(18)) }
        emptyMessage = label(R.string.ui_empty_chat, 15, R.color.app_muted).apply {
            gravity = Gravity.CENTER
            setPadding(dp(4), dp(36), dp(4), dp(16))
        }
        messages.addView(emptyMessage)
        scroll.addView(messages)
        messageScroll = scroll
        messageList = messages
        screen.addView(scroll, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))

        val footer = column().apply {
            setBackgroundColor(color(R.color.app_background))
            setPadding(dp(14), dp(8), dp(14), dp(12))
        }
        footer.addView(statusLabel(), row())
        val inputRow = LinearLayout(this).apply { gravity = Gravity.BOTTOM }
        val input = input(R.string.ui_message_hint, privateEntry = true).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or
                InputType.TYPE_TEXT_FLAG_CAP_SENTENCES or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            imeOptions = EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING or EditorInfo.IME_FLAG_NO_EXTRACT_UI
            maxLines = 5
            filters = arrayOf(InputFilter.LengthFilter(1200))
        }
        composer = input
        inputRow.addView(input, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        val send = iconButton(R.drawable.ic_private_send, R.string.ui_send) {
            val draft = input.text.toString()
            if (draft.isNotBlank()) {
                pendingDraft = draft
                controller.send(draft)
            }
        }
        sendButton = send
        inputRow.addView(send, LinearLayout.LayoutParams(dp(48), dp(48)).apply { marginStart = dp(8) })
        footer.addView(inputRow, row(top = 4))
        screen.addView(footer)
    }

    private fun renderMessages(messages: List<ChatMessage>) {
        if (messages == renderedMessages) return
        val list = checkNotNull(messageList)
        val scroll = checkNotNull(messageScroll)
        val nearBottom = list.height - scroll.height - scroll.scrollY <= dp(96)
        val append = messages.size >= renderedMessages.size &&
            messages.subList(0, renderedMessages.size) == renderedMessages
        if (!append) {
            list.removeViews(1, list.childCount - 1)
            renderedMessages = emptyList()
        }
        emptyMessage?.visibility = if (messages.isEmpty()) View.VISIBLE else View.GONE
        val additions = messages.drop(renderedMessages.size)
        additions.forEach { message ->
            val bubble = column().apply {
                val tight = dp(5).toFloat()
                val round = dp(16).toFloat()
                background = (if (message.outgoing) gradient(R.color.app_outgoing_start, R.color.app_outgoing_end)
                    else shape(R.color.app_surface, 16)).apply {
                    cornerRadii = if (message.outgoing) floatArrayOf(round, round, round, round, tight, tight, round, round)
                    else floatArrayOf(round, round, round, round, round, round, tight, tight)
                }
                setPadding(dp(13), dp(9), dp(13), dp(9))
            }
            val sender = if (message.outgoing) R.string.ui_outgoing else R.string.ui_incoming
            val body = label(null, 16).apply {
                text = message.text
                textDirection = View.TEXT_DIRECTION_FIRST_STRONG
                maxWidth = minOf(dp(416), resources.displayMetrics.widthPixels * 7 / 10)
                contentDescription = getString(sender, message.text)
                importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
            }
            bubble.addView(body)
            list.addView(bubble, LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                gravity = if (message.outgoing) Gravity.END else Gravity.START
                bottomMargin = dp(10)
            })
        }
        renderedMessages = messages.toList()
        if (nearBottom || additions.any { it.outgoing }) {
            scroll.post { scroll.scrollTo(0, list.bottom) }
        }
    }

    private fun configureServer() {
        if (dialog?.isShowing == true) return
        val contents = column().apply { setPadding(dp(24), dp(10), dp(24), dp(8)) }
        val input = input(R.string.ui_server_hint).apply {
            id = View.generateViewId()
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            setSingleLine(true)
            imeOptions = EditorInfo.IME_ACTION_GO or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
            setText(endpoint)
            setSelection(text.length)
        }
        contents.addView(label(R.string.ui_server_label, 14, R.color.app_muted).apply { labelFor = input.id })
        contents.addView(input, row(top = 8))

        val setup = AlertDialog.Builder(this)
            .setTitle(R.string.ui_new_chat)
            .setView(contents)
            .setNegativeButton(R.string.ui_cancel, null)
            .setPositiveButton(R.string.ui_create, null)
            .create()
        fun submit() {
            val normalized = runCatching { httpsEndpoint(input.text.toString().trim()) }.getOrNull()
            if (normalized == null) {
                input.error = getString(R.string.ui_invalid_server)
                return
            }
            endpoint = normalized
            if (isOnionEndpoint(normalized)) useTor = true
            setup.dismiss()
            controller.create(endpoint, useTor)
        }
        dialog = setup
        setup.window?.apply {
            addFlags(WindowManager.LayoutParams.FLAG_SECURE)
            setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE or
                WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        }
        setup.show()
        input.requestFocus()
        setup.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener { submit() }
        input.setOnEditorActionListener { _, id, _ ->
            if (id != EditorInfo.IME_ACTION_GO) return@setOnEditorActionListener false
            submit()
            true
        }
    }

    private fun shareLink(link: String) {
        val send = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(Intent.EXTRA_TEXT, link)
        }
        startActivity(Intent.createChooser(send, getString(R.string.ui_share_link)))
    }

    private fun copyLink(link: String) {
        val clip = ClipData.newPlainText(getString(R.string.ui_link_title), link).apply {
            // Android 13 hides sensitive clips from the copy preview and keyboard suggestions.
            description.extras = PersistableBundle().apply { putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true) }
        }
        getSystemService(ClipboardManager::class.java)?.setPrimaryClip(clip)
        copiedLink = link
    }

    private fun forgetClipboard(text: String) {
        val clipboard = getSystemService(ClipboardManager::class.java) ?: return
        runCatching {
            val current = clipboard.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.text?.toString()
            if (current?.trim() == text.trim()) clipboard.clearPrimaryClip()
        }
    }

    private fun openLink() {
        if (dialog?.isShowing == true) return
        val contents = column().apply { setPadding(dp(24), dp(10), dp(24), dp(8)) }
        val input = input(R.string.ui_link_hint).apply {
            id = View.generateViewId()
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            setSingleLine(true)
            imeOptions = EditorInfo.IME_ACTION_GO or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
        }
        contents.addView(label(R.string.ui_link_label, 14, R.color.app_muted).apply { labelFor = input.id })
        contents.addView(input, row(top = 8))
        val setup = AlertDialog.Builder(this)
            .setTitle(R.string.ui_open_link)
            .setView(contents)
            .setNegativeButton(R.string.ui_cancel, null)
            .setPositiveButton(R.string.ui_open, null)
            .create()
        fun submit() {
            val value = input.text.toString().trim()
            if (!isInvitationLink(value) && !value.startsWith("anonymchat-v2:")) {
                input.error = getString(R.string.ui_invalid_link)
                return
            }
            input.text.clear()
            forgetClipboard(value)
            setup.dismiss()
            controller.join(value, useTor)
        }
        dialog = setup
        setup.window?.apply {
            addFlags(WindowManager.LayoutParams.FLAG_SECURE)
            setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE or
                WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        }
        setup.show()
        input.requestFocus()
        setup.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener { submit() }
        input.setOnEditorActionListener { _, id, _ ->
            if (id != EditorInfo.IME_ACTION_GO) return@setOnEditorActionListener false
            submit()
            true
        }
    }

    private fun showGuide() {
        if (dialog?.isShowing == true) return
        val text = label(R.string.ui_guide_text, 15).apply {
            setPadding(dp(24), dp(8), dp(24), dp(8))
            setLineSpacing(0f, 1.2f)
        }
        dialog = AlertDialog.Builder(this)
            .setTitle(R.string.ui_guide_title)
            .setView(ScrollView(this).apply { addView(text) })
            .setPositiveButton(R.string.ui_guide_ok, null)
            .create()
        dialog?.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        dialog?.show()
    }

    private fun scanInvite() {
        if (scanning) return
        scanning = true
        scanner.launch(ScanOptions().apply {
            setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            setCaptureActivity(SecureCaptureActivity::class.java)
            setPrompt(getString(R.string.ui_scan_prompt))
            setBeepEnabled(false)
            setBarcodeImageEnabled(false)
        })
    }

    private fun confirmClose() {
        if (dialog?.isShowing == true) return
        dialog = AlertDialog.Builder(this)
            .setTitle(R.string.ui_close_question)
            .setMessage(R.string.ui_close_description)
            .setNegativeButton(R.string.ui_cancel, null)
            .setPositiveButton(R.string.ui_close) { _, _ ->
                hideKeyboard()
                controller.close()
            }
            .create()
        dialog?.window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        dialog?.show()
    }

    private fun hideKeyboard() {
        currentFocus?.let { focus ->
            getSystemService(InputMethodManager::class.java)?.hideSoftInputFromWindow(focus.windowToken, 0)
            focus.clearFocus()
        }
    }

    private fun scrollBody(): LinearLayout {
        val body = column().apply {
            setPadding(dp(24), dp(26), dp(24), dp(24))
            isFocusableInTouchMode = true
            clipToPadding = false
        }
        val scroll = ScrollView(this).apply {
            isFillViewport = true
            isVerticalScrollBarEnabled = false
            addView(body)
        }
        screen.addView(scroll, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
        body.requestFocus()
        return body
    }

    private fun brand() = LinearLayout(this).apply {
        gravity = Gravity.CENTER_VERTICAL
        addView(artwork(R.drawable.anonymchat_hood), LinearLayout.LayoutParams(dp(48), dp(48)))
        addView(wordmark(25), LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { marginStart = dp(8) })
    }

    private fun wordmark(size: Int) = label(null, size, bold = true).apply {
        val name = getString(R.string.ui_app_name)
        text = SpannableString(name).apply {
            setSpan(ForegroundColorSpan(color(R.color.app_accent)), name.length - 4, name.length,
                Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        }
        typeface = Typeface.create("sans-serif", Typeface.BOLD)
    }

    private fun artwork(resource: Int) = ImageView(this).apply {
        setImageResource(resource)
        scaleType = ImageView.ScaleType.FIT_CENTER
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
    }

    private fun orDivider() = LinearLayout(this).apply {
        gravity = Gravity.CENTER_VERTICAL
        val line = { LinearLayout.LayoutParams(0, dp(1), 1f) }
        addView(rule(), line())
        addView(label(R.string.ui_or, 13, R.color.app_muted).apply {
            setPadding(dp(12), 0, dp(12), 0)
        })
        addView(rule(), line())
    }

    private fun rule() = View(this).apply { setBackgroundColor(color(R.color.app_border)) }

    private fun card() = column().apply {
        background = shape(R.color.app_surface, 24, R.color.app_border)
        setPadding(dp(18), dp(18), dp(18), dp(18))
    }

    private fun statusLabel() = label(null, 14, R.color.app_muted).apply {
        accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        visibility = View.GONE
        status = this
    }

    private fun showStatus(value: String?, error: Boolean = true) {
        status?.apply {
            text = value
            setTextColor(color(if (error) R.color.app_error else R.color.app_muted))
            visibility = if (value.isNullOrBlank()) View.GONE else View.VISIBLE
        }
    }

    private fun column() = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }

    private fun label(
        resource: Int?,
        size: Int,
        tint: Int = R.color.app_text,
        bold: Boolean = false,
        heading: Boolean = false
    ) = TextView(this).apply {
        resource?.let(::setText)
        textSize = size.toFloat()
        setTextColor(color(tint))
        typeface = if (bold) Typeface.create("sans-serif-medium", Typeface.NORMAL) else Typeface.DEFAULT
        isAccessibilityHeading = heading
    }

    private fun action(resource: Int, primary: Boolean = true, icon: Int = 0, click: () -> Unit) = Button(this).apply {
        setText(resource)
        isAllCaps = false
        textSize = 16f
        typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        minHeight = dp(52)
        minimumHeight = dp(52)
        setPadding(dp(22), dp(10), dp(22), dp(10))
        stateListAnimator = null
        setTextColor(color(R.color.app_text))
        background = ripple(if (primary) primaryGradient(28) else shape(R.color.app_surface, 28, R.color.app_outline), 28)
        if (icon != 0) {
            compoundDrawablePadding = dp(8)
            setCompoundDrawablesRelativeWithIntrinsicBounds(icon, 0, 0, 0)
        }
        setOnClickListener { click() }
    }

    private fun iconButton(resource: Int, description: Int, primary: Boolean = true, click: () -> Unit) =
        ImageButton(this).apply {
            setImageResource(resource)
            contentDescription = getString(description)
            scaleType = ImageView.ScaleType.CENTER
            stateListAnimator = null
            background = ripple(if (primary) primaryGradient(24) else null, 24)
            setOnClickListener { click() }
        }

    private fun ripple(drawable: GradientDrawable?, radius: Int) = RippleDrawable(
        ColorStateList.valueOf(0x2AFFFFFF), drawable,
        GradientDrawable().apply {
            setColor(Color.WHITE)
            cornerRadius = dp(radius).toFloat()
        }
    )

    private fun input(hint: Int, privateEntry: Boolean = false): EditText {
        val field = if (privateEntry) PrivateEditText(this) else EditText(this)
        return field.apply {
            setHint(hint)
            textSize = 16f
            setTextColor(color(R.color.app_text))
            setHintTextColor(color(R.color.app_muted))
            setPadding(dp(14), dp(11), dp(14), dp(11))
            background = shape(R.color.app_surface, if (privateEntry) 24 else 14, R.color.app_border)
            minHeight = dp(48)
            isSaveEnabled = false
            isSaveFromParentEnabled = false
            setTextClassifier(TextClassifier.NO_OP)
        }
    }

    private fun shape(fill: Int, radius: Int, stroke: Int? = null) = GradientDrawable().apply {
        setColor(color(fill))
        cornerRadius = dp(radius).toFloat()
        stroke?.let { setStroke(dp(1), color(it)) }
    }

    private fun gradient(start: Int, end: Int) = GradientDrawable(
        GradientDrawable.Orientation.LEFT_RIGHT, intArrayOf(color(start), color(end))
    )

    private fun primaryGradient(radius: Int) = gradient(R.color.app_primary_start, R.color.app_primary_end).apply {
        cornerRadius = dp(radius).toFloat()
    }

    private fun row(top: Int = 0) = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
    ).apply { topMargin = dp(top) }

    private fun color(id: Int) = getColor(id)

    private fun dp(size: Int) = (resources.displayMetrics.density * size).roundToInt()
}

class SecureCaptureActivity : CaptureActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        super.onCreate(savedInstanceState)
    }
}

private class PrivateEditText(context: Context) : EditText(context) {
    init {
        customSelectionActionModeCallback = object : ActionMode.Callback {
            override fun onCreateActionMode(mode: ActionMode, menu: Menu) = true

            override fun onPrepareActionMode(mode: ActionMode, menu: Menu): Boolean {
                menu.removeItem(android.R.id.cut)
                menu.removeItem(android.R.id.copy)
                menu.removeItem(android.R.id.shareText)
                return true
            }

            override fun onActionItemClicked(mode: ActionMode, item: MenuItem) = false
            override fun onDestroyActionMode(mode: ActionMode) = Unit
        }
    }

    override fun onTextContextMenuItem(id: Int): Boolean = when (id) {
        android.R.id.cut, android.R.id.copy, android.R.id.shareText -> true
        else -> super.onTextContextMenuItem(id)
    }
}

private class InvitationQrView(context: Context, invitation: String) : View(context) {
    private val modules = QRCodeWriter().encode(invitation, BarcodeFormat.QR_CODE, 0, 0)
    private val paint = Paint()

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val scale = minOf(width, height) / modules.width
        if (scale == 0) return
        val side = scale * modules.width
        val left = (width - side) / 2f
        val top = (height - side) / 2f
        paint.color = Color.WHITE
        canvas.drawRect(left, top, left + side, top + side, paint)
        paint.color = Color.BLACK
        for (y in 0 until modules.height) {
            for (x in 0 until modules.width) {
                if (modules[x, y]) {
                    canvas.drawRect(
                        left + x * scale, top + y * scale,
                        left + (x + 1) * scale, top + (y + 1) * scale,
                        paint
                    )
                }
            }
        }
    }
}
