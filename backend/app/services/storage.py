"""S3 存取（GPX 與頭像）：presigned POST 上傳、讀檔、presigned GET 下載、刪除。

瀏覽器直傳 S3，檔案不經過 API；API 只發 URL、事後讀檔驗證。
EC2 上用 instance role 取得權限（boto3 預設憑證鏈），不在設定裡放 access key。

上傳一律先進暫存區 tmp-uploads/（bucket lifecycle 1 天後自動刪除），確認內容合格後
才寫到正式位置 users/...。沒完成的上傳不會永遠留在 S3，也不會被每日備份同步到大阪。
"""

import logging
from dataclasses import dataclass
from functools import lru_cache
from urllib.parse import quote

import boto3
from botocore.client import BaseClient
from botocore.config import Config
from botocore.exceptions import ClientError

from app.core.config import get_settings
from app.core.errors import ApiError

logger = logging.getLogger(__name__)

GPX_CONTENT_TYPE = "application/gpx+xml"
# 頭像一律是瀏覽器重新編碼的 JPEG：不收 SVG／HTML 等可夾帶腳本的格式
AVATAR_CONTENT_TYPE = "image/jpeg"


# bucket lifecycle 規則 expire-tmp-uploads 以這個前綴刪除 1 天前的暫存檔（deploy-aws.md 第 5 節）
UPLOAD_PREFIX = "tmp-uploads/"


def upload_key(user_id: int, upload_id: str, ext: str) -> str:
    """presigned POST 的暫存位置；和正式檔案分開，送錯 id 也碰不到既有的路線或頭像。"""
    return f"{UPLOAD_PREFIX}{user_id}/{upload_id}.{ext}"


def gpx_key(user_id: int, route_public_id: str) -> str:
    """S3 key 由 user 與 route id 推得，前端無法指定。"""
    return f"users/{user_id}/routes/{route_public_id}.gpx"


def avatar_key(user_id: int, upload_id: str) -> str:
    """每次上傳換新 key（舊檔確認後刪掉），瀏覽器快取不會拿到舊圖。"""
    return f"users/{user_id}/avatar/{upload_id}.jpg"


@dataclass(frozen=True)
class PresignedUpload:
    url: str
    fields: dict[str, str]


class GpxStorage:
    def __init__(self, client: BaseClient, bucket: str) -> None:
        self.client = client
        self.bucket = bucket

    def presign_upload(
        self, key: str, max_bytes: int, expires: int, content_type: str = GPX_CONTENT_TYPE
    ) -> PresignedUpload:
        # policy 限定 key、Content-Type 與大小，超過的檔案 S3 直接拒收
        post = self.client.generate_presigned_post(
            Bucket=self.bucket,
            Key=key,
            Fields={"Content-Type": content_type},
            Conditions=[
                {"Content-Type": content_type},
                ["content-length-range", 1, max_bytes],
            ],
            ExpiresIn=expires,
        )
        return PresignedUpload(url=post["url"], fields=post["fields"])

    def read(self, key: str, max_bytes: int, label: str = "GPX 檔案") -> bytes | None:
        """讀整檔；不存在回 None。超過上限丟 ApiError（理論上已被 policy 擋下）。"""
        try:
            head = self.client.head_object(Bucket=self.bucket, Key=key)
        except ClientError as e:
            if e.response.get("Error", {}).get("Code") in ("404", "NoSuchKey", "NotFound"):
                return None
            raise
        if head["ContentLength"] > max_bytes:
            raise ApiError(413, "file_too_large", f"{label}超過大小上限")
        obj = self.client.get_object(Bucket=self.bucket, Key=key)
        return obj["Body"].read()

    def put(self, key: str, data: bytes, content_type: str = GPX_CONTENT_TYPE) -> None:
        """直接寫檔：匯入公開路線，以及把驗證過的暫存上傳寫到正式位置。"""
        self.client.put_object(Bucket=self.bucket, Key=key, Body=data, ContentType=content_type)

    def presign_download(self, key: str, filename: str, expires: int) -> str:
        # 中文檔名用 RFC 5987 的 filename*
        disposition = f"attachment; filename*=UTF-8''{quote(filename)}"
        return self.client.generate_presigned_url(
            "get_object",
            Params={
                "Bucket": self.bucket,
                "Key": key,
                "ResponseContentDisposition": disposition,
                "ResponseContentType": GPX_CONTENT_TYPE,
            },
            ExpiresIn=expires,
        )

    def presign_view(self, key: str, content_type: str, expires: int) -> str:
        """可直接放進 <img> 的短效 GET URL（inline，不觸發下載）。"""
        return self.client.generate_presigned_url(
            "get_object",
            Params={"Bucket": self.bucket, "Key": key, "ResponseContentType": content_type},
            ExpiresIn=expires,
        )

    def delete(self, key: str) -> None:
        self.client.delete_object(Bucket=self.bucket, Key=key)

    def delete_quietly(self, key: str) -> None:
        """DB 已 commit 之後的清理：失敗只記 log，不讓已成功的請求變成 500。"""
        try:
            self.delete(key)
        except Exception:  # noqa: BLE001 - 清理失敗不影響結果；暫存檔另有 lifecycle 兜底
            logger.warning("S3 刪除失敗：%s", key, exc_info=True)


def build_s3_client(region: str) -> BaseClient:
    # regional endpoint 與 SigV4，presigned URL 才不會被 307 轉址導致 CORS 失敗；
    # dual-stack（s3.dualstack.<region>）讓沒有公有 IPv4 的主機也連得到 S3
    return boto3.client(
        "s3",
        region_name=region,
        config=Config(
            signature_version="s3v4",
            s3={"addressing_style": "virtual"},
            use_dualstack_endpoint=True,
        ),
    )


@lru_cache
def _default_storage(bucket: str, region: str) -> GpxStorage:
    return GpxStorage(build_s3_client(region), bucket)


def get_storage() -> GpxStorage:
    settings = get_settings()
    if not settings.s3_bucket:
        raise ApiError(503, "storage_unavailable", "S3 尚未設定")
    return _default_storage(settings.s3_bucket, settings.s3_region)
