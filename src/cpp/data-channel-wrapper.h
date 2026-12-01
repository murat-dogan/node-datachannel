#ifndef DATA_CHANNEL_WRAPPER_H
#define DATA_CHANNEL_WRAPPER_H

#include <string>
#include <memory>
#include <unordered_set>

#include <napi.h>
#include <rtc/rtc.hpp>

#include "thread-safe-callback.h"

class DataChannelWrapper : public Napi::ObjectWrap<DataChannelWrapper>
{
public:
  static Napi::FunctionReference constructor;
  static Napi::Object Init(Napi::Env env, Napi::Object exports);
  DataChannelWrapper(const Napi::CallbackInfo &info);
  ~DataChannelWrapper();

  // Functions
  void close(const Napi::CallbackInfo &info);
  Napi::Value getLabel(const Napi::CallbackInfo &info);
  Napi::Value getId(const Napi::CallbackInfo &info);
  Napi::Value getProtocol(const Napi::CallbackInfo &info);
  Napi::Value sendMessage(const Napi::CallbackInfo &info);
  Napi::Value sendMessageBinary(const Napi::CallbackInfo &info);
  Napi::Value isOpen(const Napi::CallbackInfo &info);
  Napi::Value bufferedAmount(const Napi::CallbackInfo &info);
  Napi::Value maxMessageSize(const Napi::CallbackInfo &info);
  void setBufferedAmountLowThreshold(const Napi::CallbackInfo &info);

  // Callbacks
  void onOpen(const Napi::CallbackInfo &info);
  void onClosed(const Napi::CallbackInfo &info);
  void onError(const Napi::CallbackInfo &info);
  void onBufferedAmountLow(const Napi::CallbackInfo &info);
  void onMessage(const Napi::CallbackInfo &info);

  // Close all existing DataChannels
  static void CloseAll();

  // Reset all Callbacks for existing DataChannels
  static void CleanupAll();

private:
  static std::unordered_set<DataChannelWrapper *> instances;

  void doClose();
  void doCleanup();

  // Delays the closed callback until the queued messages have been delivered
  void waitForMessages();
  // Ends the wait, if there is one. Must be called when the queued messages are dropped, because
  // the close marker is dropped with them.
  void queueClosedIfWaiting();
  void queueClosed();

  // Only used in the main thread
  enum class CloseState
  {
    None,
    WaitingForMessages, // The close marker is in the queue of mOnMessageCallback
    ClosedQueued        // The closed callback and the cleanup are in the queue of mOnClosedCallback
  };
  CloseState mCloseState = CloseState::None;

  // Each message posted to mOnMessageCallback holds a copy of this until it has been handled or
  // dropped, so use_count() is greater than 1 while there are messages in the queue. Only used in
  // the main thread, and replaced with mOnMessageCallback, as messages in an aborted queue are
  // never freed.
  std::shared_ptr<void> mQueuedMessages = nullptr;

  std::string mLabel;
  std::shared_ptr<rtc::DataChannel> mDataChannelPtr = nullptr;

  // Callback Ptrs
  std::unique_ptr<ThreadSafeCallback> mOnOpenCallback = nullptr;
  std::unique_ptr<ThreadSafeCallback> mOnClosedCallback = nullptr;
  std::unique_ptr<ThreadSafeCallback> mOnErrorCallback = nullptr;
  std::unique_ptr<ThreadSafeCallback> mOnBufferedAmountLowCallback = nullptr;
  std::unique_ptr<ThreadSafeCallback> mOnMessageCallback = nullptr;
};

#endif // DATA_CHANNEL_WRAPPER_H
