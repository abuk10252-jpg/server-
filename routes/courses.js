const express = require("express");
const router = express.Router();
const multer = require("multer");
const { v4: uuidv4 } = require("uuid");
const admin = require("firebase-admin");
const { db } = require("../utils/firebase");
const { uploadToR2, deleteFromR2 } = require("../utils/r2");
const { notifyAllUsers } = require("../utils/push");

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 500 * 1024 * 1024 }, // لغاية 500 ميجا للملف الواحد
});

async function verifyToken(req, res, next) {
  try {
    const token = req.headers.authorization?.split(" ")[1];
    if (!token) return res.status(401).json({ error: "No token provided" });

    const decoded = await admin.auth().verifyIdToken(token);
    req.uid = decoded.uid;
    next();
  } catch {
    return res.status(401).json({ error: "Invalid token" });
  }
}

async function loadUser(req, res, next) {
  try {
    const doc = await db.collection("users").doc(req.uid).get();
    req.user = doc.exists ? { id: req.uid, ...doc.data() } : null;
    next();
  } catch {
    return res.status(500).json({ error: "Server error" });
  }
}

async function requireAdmin(req, res, next) {
  if (!req.user || (req.user.role !== "admin" && req.user.role !== "super_admin")) {
    return res.status(403).json({ error: "Admins only" });
  }
  next();
}

router.post("/", verifyToken, loadUser, requireAdmin, async (req, res) => {
  try {
    const { name, name_ar, description, description_ar } = req.body;
    if (!name) return res.status(400).json({ error: "Name is required" });

    const courseData = {
      name,
      name_ar: name_ar || "",
      description: description || "",
      description_ar: description_ar || "",
      files: [],
      created_at: Date.now(),
      created_by: req.uid,
    };

    const docRef = await db.collection("courses").add(courseData);
    return res.json({ success: true, id: docRef.id, course: { id: docRef.id, ...courseData } });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.get("/", verifyToken, async (req, res) => {
  try {
    const snapshot = await db.collection("courses").orderBy("created_at", "desc").get();
    const courses = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    return res.json({ courses });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.get("/:id", verifyToken, async (req, res) => {
  try {
    const doc = await db.collection("courses").doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ error: "Course not found" });
    return res.json({ course: { id: doc.id, ...doc.data() } });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.put("/:id", verifyToken, loadUser, requireAdmin, async (req, res) => {
  try {
    const { name, name_ar, description, description_ar } = req.body;
    const updates = {};
    if (name !== undefined) updates.name = name;
    if (name_ar !== undefined) updates.name_ar = name_ar;
    if (description !== undefined) updates.description = description;
    if (description_ar !== undefined) updates.description_ar = description_ar;

    await db.collection("courses").doc(req.params.id).update(updates);
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.delete("/:id", verifyToken, loadUser, requireAdmin, async (req, res) => {
  try {
    await db.collection("courses").doc(req.params.id).delete();
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post("/:id/files", verifyToken, loadUser, requireAdmin, upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });

    const courseRef = db.collection("courses").doc(req.params.id);
    const courseDoc = await courseRef.get();
    if (!courseDoc.exists) return res.status(404).json({ error: "Course not found" });

    const fileId = uuidv4();
    const ext = (req.file.originalname.split(".").pop() || "").toLowerCase();
    const storagePath = `courses/${req.params.id}/${fileId}.${ext}`;

    // React Native بيبعت اسم الملف مُرمّز (percent-encoded) لو فيه حروف عربية،
    // فبنفكه هنا عشان الاسم يرجع يبان صح
    let decodedOriginalName = req.file.originalname;
    try {
      decodedOriginalName = decodeURIComponent(req.file.originalname);
    } catch {
      // لو مش مرمّز أصلاً، سيبه زي ما هو
    }

    // لو الأدمن كتب اسم مخصص للملف، بنستخدمه؛ لو لأ بنستخدم الاسم الأصلي بعد فكه
    const displayName = (req.body.name && req.body.name.trim()) || decodedOriginalName;
    const folder = (req.body.folder && req.body.folder.trim()) || "General";
    // silent=1 -> رفع جماعي (مثلاً من استيراد Drive): بدون إشعار ولا منشور أخبار ولا Push لكل ملف
    const silent = req.body.silent === "1" || req.body.silent === "true";

    const url = await uploadToR2(req.file.buffer, storagePath, req.file.mimetype);

    const fileData = {
      id: fileId,
      name: displayName,
      folder,
      type: ext,
      url,
      path: storagePath,
      size: req.file.size,
      uploaded_at: Date.now(),
      uploaded_by: req.uid,
    };

    await courseRef.update({
      files: admin.firestore.FieldValue.arrayUnion(fileData),
    });

    if (!silent) {
      // إشعار + منشور في الأخبار بالملف الجديد ومساره الكامل
      const courseData = courseDoc.data();
      const courseName = courseData.name_ar || courseData.name || "";
      const uploaderName = req.user?.name || req.user?.displayName || "Admin";

      db.collection("notifications").add({
        title: "ملف جديد",
        body: `${uploaderName} رفع "${displayName}" في مجلد "${folder}" - مادة ${courseName}`,
        course_id: req.params.id,
        course_name: courseName,
        folder,
        file_id: fileId,
        file_name: displayName,
        file_type: ext,
        created_at: Date.now(),
        read: false,
      }).catch(err => console.error("notification error:", err.message));

      // منشور الأخبار بتاع الملف الجديد نوعه "file" مش "news" العادي،
      // عشان الفرونت إند يعرضه كمربع صغير بدون تعليقات، ويودي مباشرة للملف
      db.collection("news").add({
        type: "file",
        title: "ملف جديد",
        title_ar: "ملف جديد",
        content: `تم رفع "${displayName}" في مجلد "${folder}" - مادة ${courseName}`,
        content_ar: `تم رفع "${displayName}" في مجلد "${folder}" - مادة ${courseName}`,
        course_id: req.params.id,
        folder,
        file_id: fileId,
        file_name: displayName,
        file_type: ext,
        created_by: req.uid,
        created_by_name: uploaderName,
        created_by_photo: req.user?.profile_pic || "",
        created_at: Date.now(),
        reactions: {},
        user_reactions: {},
        comments: [],
      }).catch(err => console.error("news post error:", err.message));

      // إشعار Push حقيقي يبان في شريط إشعارات الموبايل لكل الطلاب (ما عدا اللي رفع الملف)
      notifyAllUsers({
        title: "ملف جديد",
        body: `${uploaderName} رفع "${displayName}" في مجلد "${folder}" - مادة ${courseName}`,
        data: { course_id: req.params.id, file_id: fileId },
        excludeUid: req.uid,
      }).catch(err => console.error("push notification error:", err.message));
    }

    return res.json({ success: true, file: fileData });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: err.message || "Failed to upload file" });
  }
});




// إدارة الملفات من CHEMI: تظل محمية بتوكن Firebase لمستخدم admin/super_admin.
router.patch('/:id/files/:fileId/move', verifyToken, loadUser, requireAdmin, async (req, res) => {
  try {
    const folder = String(req.body?.folder || '').trim();
    if (!folder || folder.length > 120) return res.status(400).json({ error: 'Valid folder is required' });
    const courseRef = db.collection('courses').doc(req.params.id);
    const snap = await courseRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'Course not found' });
    const files = snap.data().files || [];
    const target = files.find(f => f.id === req.params.fileId);
    if (!target) return res.status(404).json({ error: 'File not found' });
    if (String(target.folder || 'General') === folder) return res.json({ success: true, unchanged: true, file: target });
    const updated = files.map(f => f.id === req.params.fileId ? { ...f, folder, updated_at: Date.now(), moved_by: req.uid } : f);
    await courseRef.update({ files: updated });
    return res.json({ success: true, file: updated.find(f => f.id === req.params.fileId) });
  } catch (err) {
    console.error('Move file error:', err);
    return res.status(500).json({ error: 'Failed to move file' });
  }
});

// الحذف لا يتم إلا مع confirm=true؛ CHEMI يجب أن يطلب موافقة صريحة قبل استدعاء هذا المسار.
router.delete('/:id/files/:fileId', verifyToken, loadUser, requireAdmin, async (req, res) => {
  try {
    if (req.body?.confirm !== true) return res.status(428).json({ error: 'Explicit confirmation required', confirmation_required: true });
    const courseRef = db.collection('courses').doc(req.params.id);
    const courseDoc = await courseRef.get();
    if (!courseDoc.exists) return res.status(404).json({ error: 'Course not found' });
    const files = courseDoc.data().files || [];
    const target = files.find(f => f.id === req.params.fileId);
    if (!target) return res.status(404).json({ error: 'File not found' });
    await courseRef.update({ files: files.filter(f => f.id !== req.params.fileId) });
    if (target.path) await deleteFromR2(target.path);
    return res.json({ success: true, deleted_file: { id: target.id, name: target.name, folder: target.folder } });
  } catch (err) {
    console.error('Delete file error:', err);
    return res.status(500).json({ error: 'Failed to delete file' });
  }
});

module.exports = router;
