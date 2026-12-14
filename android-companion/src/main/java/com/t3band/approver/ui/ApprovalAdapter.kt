package com.t3band.approver.ui

import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.TextView
import androidx.core.content.ContextCompat
import androidx.recyclerview.widget.RecyclerView
import com.t3band.approver.R
import com.t3band.approver.policy.SafetyPolicy
import com.t3band.approver.t3.PendingApproval
import org.json.JSONObject

/**
 * Renders the full, untruncated approval list on the phone. The phone is the
 * authoritative approver, so every item can be accepted or rejected here.
 */
class ApprovalAdapter(
    private val revisionOf: (PendingApproval) -> String,
    private val onDecision: (PendingApproval, String, String) -> Unit,
) : RecyclerView.Adapter<ApprovalAdapter.Holder>() {

    private val items = mutableListOf<PendingApproval>()

    fun submit(newItems: List<PendingApproval>) {
        items.clear()
        items.addAll(newItems)
        notifyDataSetChanged()
    }

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): Holder {
        val view = LayoutInflater.from(parent.context)
            .inflate(R.layout.item_approval, parent, false)
        return Holder(view)
    }

    override fun onBindViewHolder(holder: Holder, position: Int) {
        holder.bind(items[position])
    }

    override fun getItemCount(): Int = items.size

    inner class Holder(view: View) : RecyclerView.ViewHolder(view) {
        private val riskBadge: TextView = view.findViewById(R.id.tvRiskBadge)
        private val threadTitle: TextView = view.findViewById(R.id.tvThreadTitle)
        private val prompt: TextView = view.findViewById(R.id.tvPrompt)
        private val reason: TextView = view.findViewById(R.id.tvReason)
        private val approve: Button = view.findViewById(R.id.btnApprove)
        private val reject: Button = view.findViewById(R.id.btnReject)

        fun bind(item: PendingApproval) {
            val assessment = assess(item)
            // Bind the revision shown to the user; the decision is rejected
            // server-side if the request changed before the tap lands (TOCTOU).
            val rev = revisionOf(item)
            threadTitle.text = item.threadTitle.ifBlank { "未命名线程" }
            prompt.text = item.prompt.ifBlank { "（无请求内容）" }

            val notes = buildString {
                if (item.reason.isNotBlank()) append(item.reason)
                if (item.userOnly) {
                    if (isNotEmpty()) append(" · ")
                    append("仅限用户本人")
                }
                if (!item.detailReady) {
                    if (isNotEmpty()) append(" · ")
                    append("详情未就绪")
                }
            }
            reason.text = if (notes.isBlank()) "原因: 未提供" else "原因: $notes"

            val (label, colorRes) = badge(assessment)
            riskBadge.text = label
            riskBadge.setTextColor(ContextCompat.getColor(itemView.context, colorRes))

            approve.setOnClickListener { onDecision(item, "accept", rev) }
            reject.setOnClickListener { onDecision(item, "decline", rev) }
        }

        private fun assess(item: PendingApproval): SafetyPolicy.Assessment {
            val request = JSONObject()
                .put("requestKind", item.requestKind)
                .put("prompt", item.prompt)
                .put("reason", item.reason)
                .put("userOnly", item.userOnly)
                .put("detailReady", item.detailReady)
            return SafetyPolicy.assess(request)
        }

        private fun badge(assessment: SafetyPolicy.Assessment): Pair<String, Int> = when {
            assessment.risk == "high" -> "高风险 · 仅手机" to R.color.risk_high
            assessment.risk == "medium" -> "中风险 · 仅手机" to R.color.risk_medium
            assessment.allowWatchApprove -> "低风险 · 可手环批准" to R.color.risk_low
            else -> "仅手机" to R.color.risk_locked
        }
    }
}
