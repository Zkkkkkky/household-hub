"""Local Windows dialog. The parent reads the result over a private pipe."""
import json
import sys
import tkinter as tk
from tkinter import messagebox, ttk


def dialog():
    if sys.stdin.isatty() or sys.stdout.isatty():
        return
    initial = json.loads(sys.stdin.readline())
    root = tk.Tk()
    root.withdraw()
    root.title("家庭管家 · TP-LINK 双摄")
    root.resizable(False, False)
    root.attributes("-topmost", True)
    box = ttk.Frame(root, padding=20)
    box.grid()
    ttk.Label(box, text="TL-IPC44AW 双摄版  ·  检测两个镜头", font=("Microsoft YaHei UI", 13, "bold")).grid(
        row=0, columnspan=2, sticky="w", pady=(0, 12))
    entries = []
    for i, (name, value) in enumerate((("局域网 IP", initial["host"]), ("设备账号", "admin"), ("设备密码", "")), 1):
        ttk.Label(box, text=name).grid(row=i, column=0, sticky="w", padx=(0, 20))
        entry = ttk.Entry(box, width=32, show="●" if i == 3 else "")
        entry.insert(0, value)
        entry.grid(row=i, column=1, sticky="ew", pady=4)
        entries.append(entry)
    ttk.Label(box, text="请核对 IP，使用 TP-LINK 物联中的设备密码（视频加密密码）。\n"
              "两路可用后，凭据由当前 Windows 账户加密保存。\n"
              "仅在局域网检测视频，不录制、不发给云端。",
              justify="left").grid(row=4, columnspan=2, sticky="w", pady=12)

    def submit(event=None):
        host, user, password = (entry.get() for entry in entries)
        if not password or not host.strip() or not user.strip():
            return
        button.configure(state="disabled", text="正在检测两路视频…")
        root.unbind("<Return>")
        entries[-1].delete(0, tk.END)
        root.update_idletasks()
        print(json.dumps({"host": host.strip(), "username": user.strip(), "password": password}), flush=True)
        # The parent owns the probe timeout. Keep the window responsive.
        import threading
        reply = []

        def read_reply():
            reply.append(sys.stdin.readline())

        def check():
            if not reply:
                root.after(100, check)
                return
            result = json.loads(reply[0] or "{}")
            if result.get("saved"):
                messagebox.showinfo(root.title(), result["message"] +
                                    "\n\n已接入双摄。登录本机或家庭 HTTPS 看板后，在「全屋设备」选择通道播放。", parent=root)
            else:
                messagebox.showerror(root.title(), result.get("message", "未完成配置，请重新运行。"), parent=root)
            root.destroy()

        root.protocol("WM_DELETE_WINDOW", lambda: None)
        threading.Thread(target=read_reply, daemon=True).start()
        check()

    button = ttk.Button(box, text="检测并接入", command=submit)
    button.grid(row=5, columnspan=2, sticky="ew")
    root.bind("<Return>", submit)
    root.update_idletasks()
    root.geometry(f"+{max(0, (root.winfo_screenwidth()-root.winfo_reqwidth())//2)}"
                  f"+{max(0, (root.winfo_screenheight()-root.winfo_reqheight())//2)}")
    root.deiconify()
    entries[-1].focus_force()
    root.mainloop()


if __name__ == "__main__":
    dialog()
